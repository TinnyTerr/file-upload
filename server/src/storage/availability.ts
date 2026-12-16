import type { Stats } from "node:fs";
import { constants } from "node:fs";
import { access, stat, statfs } from "node:fs/promises";
import { HttpError } from "../httpError.ts";
import { getLogger } from "../logging.ts";
import { storageRoot } from "./paths.ts";

const log = getLogger("app.storage.availability");

const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
const DEFAULT_COOLDOWN_MS = 5_000;
const DEFAULT_RECOVERY_INTERVAL_MS = 15_000;
const LOW_DISK_CAP_BYTES = 100 * 1024 * 1024;
const LOW_DISK_FRACTION = 0.05;

const STORAGE_IO_CODES = new Set([
	"EIO",
	"ESTALE",
	"ENXIO",
	"EROFS",
	"ENOSPC",
	"EACCES",
	"EPERM",
	"ENOTCONN",
	"ETIMEDOUT",
	"EBUSY",
	"ENODEV",
	"ENOENT",
]);

/** True when `err` looks like a filesystem/mount I/O failure. */
export function isStorageIoError(err: unknown): boolean {
	if (!err || typeof err !== "object" || !("code" in err)) return false;
	return STORAGE_IO_CODES.has(String((err as { code?: unknown }).code));
}

export interface StorageProbeResult {
	status: "ok" | "degraded" | "error";
	detail?: string;
	diskUsage: { total: number; free: number } | null;
	checkedAt: number;
}

export interface StatfsLike {
	blocks: number | bigint;
	bsize: number | bigint;
	bavail: number | bigint;
}

export interface StorageAvailabilityDeps {
	storageRoot?: () => string;
	stat?: (path: string) => Promise<Pick<Stats, "isDirectory" | "size">>;
	access?: (path: string, mode?: number) => Promise<void>;
	statfs?: (path: string) => Promise<StatfsLike>;
	probeTimeoutMs?: number;
	cooldownMs?: number;
	recoveryIntervalMs?: number;
}

class StorageTimeoutError extends Error {
	constructor(label: string) {
		super(`${label} timed out`);
		this.name = "StorageTimeoutError";
	}
}

function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
	label: string,
): Promise<T> {
	// Prevent late rejections on an already-timed-out OS call from triggering
	// process-level unhandledRejection (which tears down the server).
	promise.catch(() => {});
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(new StorageTimeoutError(label));
		}, ms);
		timer.unref?.();
		promise.then(
			(val) => {
				clearTimeout(timer);
				resolve(val);
			},
			(err) => {
				clearTimeout(timer);
				reject(err);
			},
		);
	});
}

function errCode(err: unknown): string {
	if (err && typeof err === "object" && "code" in err) {
		return String((err as { code?: unknown }).code ?? "");
	}
	return "";
}

/** Timeout-bounded, single-flight circuit breaker for the local blob storage
 * mount. Prevents hung/dead NFS/FUSE/disk I/O from freezing the event loop
 * across health probes, reads, and writes. */
export class StorageAvailability {
	private available = true;
	private lastResult: StorageProbeResult | null = null;
	private lastRoot: string | null = null;
	private inFlight: Promise<StorageProbeResult> | null = null;
	private recoveryTimer: ReturnType<typeof setInterval> | null = null;

	private readonly getRoot: () => string;
	private readonly statFn: (
		path: string,
	) => Promise<Pick<Stats, "isDirectory" | "size">>;
	private readonly accessFn: (path: string, mode?: number) => Promise<void>;
	private readonly statfsFn: (path: string) => Promise<StatfsLike>;
	private readonly probeTimeoutMs: number;
	private readonly cooldownMs: number;
	private readonly recoveryIntervalMs: number;

	constructor(deps: StorageAvailabilityDeps = {}) {
		this.getRoot = deps.storageRoot ?? storageRoot;
		this.statFn = deps.stat ?? ((p) => stat(p));
		this.accessFn = deps.access ?? ((p, mode) => access(p, mode));
		this.statfsFn =
			deps.statfs ??
			((p) => statfs(p, { bigint: true }) as Promise<StatfsLike>);
		this.probeTimeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
		this.cooldownMs = deps.cooldownMs ?? DEFAULT_COOLDOWN_MS;
		this.recoveryIntervalMs =
			deps.recoveryIntervalMs ?? DEFAULT_RECOVERY_INTERVAL_MS;
	}

	isKnownUnavailable(): boolean {
		return this.lastRoot === this.getRoot() && !this.available;
	}

	cachedDiskUsage(): { total: number; free: number } | null {
		if (this.isKnownUnavailable()) return null;
		if (this.lastRoot !== this.getRoot()) return null;
		return this.lastResult?.diskUsage ?? null;
	}

	async probe(opts: { force?: boolean } = {}): Promise<StorageProbeResult> {
		const root = this.getRoot();
		if (this.inFlight && this.lastRoot === root) {
			return this.inFlight;
		}
		if (
			!opts.force &&
			this.lastResult &&
			this.lastRoot === root &&
			Date.now() - this.lastResult.checkedAt < this.cooldownMs
		) {
			return this.lastResult;
		}

		const run = this.runProbe(root);
		this.lastRoot = root;
		this.inFlight = run;
		try {
			return await run;
		} finally {
			if (this.inFlight === run) this.inFlight = null;
		}
	}

	private async runProbe(root: string): Promise<StorageProbeResult> {
		const prevAvailable = this.available;
		let result: StorageProbeResult;

		try {
			result = await withTimeout(
				this.probeOnce(root),
				this.probeTimeoutMs,
				"storage probe",
			);
		} catch (err) {
			if (err instanceof StorageTimeoutError) {
				log.error(`storage probe timed out after ${this.probeTimeoutMs}ms`);
				result = {
					status: "error",
					detail: "storage probe timed out",
					diskUsage: null,
					checkedAt: Date.now(),
				};
			} else {
				log.warning(
					`storage probe failed: ${err instanceof Error ? err.message : String(err)}`,
				);
				result = {
					status: "error",
					detail: "storage directory unavailable",
					diskUsage: null,
					checkedAt: Date.now(),
				};
			}
		}

		const nextAvailable = result.status !== "error";
		this.available = nextAvailable;
		this.lastResult = result;
		this.lastRoot = root;

		if (prevAvailable && !nextAvailable) {
			log.error(
				`storage marked unavailable: ${result.detail ?? "unknown error"}`,
			);
			this.startRecoveryTimer();
		} else if (!prevAvailable && nextAvailable) {
			log.info("storage recovered and is available again");
			this.stopRecoveryTimer();
		} else if (nextAvailable) {
			this.stopRecoveryTimer();
		}

		return result;
	}

	private async probeOnce(root: string): Promise<StorageProbeResult> {
		try {
			const st = await this.statFn(root);
			if (!st.isDirectory()) {
				log.warning(`storage check failed: ${root} is not a directory`);
				return {
					status: "error",
					detail: "storage directory unavailable",
					diskUsage: null,
					checkedAt: Date.now(),
				};
			}
		} catch (err) {
			log.warning(
				`storage check failed: ${err instanceof Error ? err.message : String(err)}`,
			);
			return {
				status: "error",
				detail: "storage directory unavailable",
				diskUsage: null,
				checkedAt: Date.now(),
			};
		}

		try {
			await this.accessFn(root, constants.R_OK | constants.W_OK);
		} catch (err) {
			log.warning(
				`storage directory not writable: ${err instanceof Error ? err.message : String(err)}`,
			);
			return {
				status: "error",
				detail: "storage directory not writable",
				diskUsage: null,
				checkedAt: Date.now(),
			};
		}

		let diskUsage: { total: number; free: number } | null = null;
		try {
			const sf = await this.statfsFn(root);
			const total = Number(BigInt(sf.blocks) * BigInt(sf.bsize));
			const free = Number(BigInt(sf.bavail) * BigInt(sf.bsize));
			diskUsage = { total, free };
		} catch (err) {
			log.warning(
				`storage statfs failed: ${err instanceof Error ? err.message : String(err)}`,
			);
			return {
				status: "error",
				detail: "storage filesystem unavailable",
				diskUsage: null,
				checkedAt: Date.now(),
			};
		}

		if (diskUsage.total > 0 && diskUsage.free <= 0) {
			log.warning("storage check failed: storage disk full");
			return {
				status: "error",
				detail: "storage disk full",
				diskUsage,
				checkedAt: Date.now(),
			};
		}

		const lowThreshold = Math.min(
			LOW_DISK_CAP_BYTES,
			Math.floor(diskUsage.total * LOW_DISK_FRACTION),
		);
		if (diskUsage.total > 0 && diskUsage.free < lowThreshold) {
			log.warning(
				`storage check degraded: free=${diskUsage.free} threshold=${lowThreshold}`,
			);
			return {
				status: "degraded",
				detail: "storage disk space low",
				diskUsage,
				checkedAt: Date.now(),
			};
		}

		return {
			status: "ok",
			diskUsage,
			checkedAt: Date.now(),
		};
	}

	private startRecoveryTimer(): void {
		if (this.recoveryTimer || this.recoveryIntervalMs <= 0) return;
		this.recoveryTimer = setInterval(() => {
			void this.probe({ force: true });
		}, this.recoveryIntervalMs);
		this.recoveryTimer.unref?.();
	}

	private stopRecoveryTimer(): void {
		if (!this.recoveryTimer) return;
		clearInterval(this.recoveryTimer);
		this.recoveryTimer = null;
	}

	/** Re-probes storage after an I/O failure. Returns true if storage is still available. */
	async reportIoFailure(err?: unknown): Promise<boolean> {
		if (err !== undefined) {
			log.warning(
				`storage I/O failure reported: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		const res = await this.probe({ force: true });
		return res.status !== "error";
	}

	/** Fast-fail gate for upload/write routes: zero latency when healthy;
	 * re-probes after cooldown when unavailable, else throws 503. */
	async ensureAvailableForWrite(): Promise<void> {
		if (!this.isKnownUnavailable()) return;
		const res = await this.probe();
		if (res.status === "error") {
			throw new HttpError(503, "storage unavailable");
		}
	}

	/** Non-blocking cooldown probe for sync write entry points that return 503 immediately. */
	triggerCooldownProbe(): void {
		if (this.isKnownUnavailable()) {
			void this.probe();
		}
	}

	/** Timeout-bounded async stat for a file path. Returns null if missing,
	 * timed out, or storage is known unavailable (tripping the breaker on I/O errors/timeouts). */
	async statPath(
		path: string,
		timeoutMs?: number,
	): Promise<Pick<Stats, "isDirectory" | "size"> | null> {
		if (this.isKnownUnavailable()) return null;
		try {
			return await withTimeout(
				this.statFn(path),
				timeoutMs ?? this.probeTimeoutMs,
				"stat",
			);
		} catch (err) {
			const code = errCode(err);
			if (code === "ENOENT" || code === "ENOTDIR") {
				return null;
			}
			await this.reportIoFailure(err);
			return null;
		}
	}

	reset(): void {
		this.stopRecoveryTimer();
		this.available = true;
		this.lastResult = null;
		this.lastRoot = null;
		this.inFlight = null;
	}

	dispose(): void {
		this.reset();
	}
}

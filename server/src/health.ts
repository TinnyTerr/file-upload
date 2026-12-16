import { accessSync, constants, statSync } from "node:fs";
import type { AppState } from "./appState.ts";
import { getMasterKey } from "./config.ts";
import { getLogger } from "./logging.ts";
import { diskUsageBytes } from "./storage/accounting.ts";
import { storageRoot } from "./storage/paths.ts";

const log = getLogger("app.health");

const LOW_DISK_CAP_BYTES = 100 * 1024 * 1024;
const LOW_DISK_FRACTION = 0.05;

export type CheckStatus = "ok" | "degraded" | "error";

export interface HealthCheckResult {
	status: CheckStatus;
	detail?: string;
}

export interface HealthReport {
	status: CheckStatus;
	detail?: string;
	checks: {
		database: HealthCheckResult;
		storage: HealthCheckResult;
		crypto: HealthCheckResult;
		uploads: HealthCheckResult;
	};
}

export interface HealthDeps {
	storageRoot?: () => string;
	statSync?: typeof statSync;
	accessSync?: typeof accessSync;
	diskUsageBytes?: () => { total: number; free: number } | null;
}

function checkDatabase(state: AppState): HealthCheckResult {
	try {
		const row = state.db.get<{ ok: number }>(
			"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'users' LIMIT 1",
		);
		if (row?.ok === 1) return { status: "ok" };
		log.warning("health check database failed: users table missing");
		return { status: "error", detail: "database schema unavailable" };
	} catch (err) {
		log.warning(
			`health check database failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return { status: "error", detail: "database unavailable" };
	}
}

function checkStorageWithDeps(deps: Required<HealthDeps>): HealthCheckResult {
	const root = deps.storageRoot();
	try {
		const stat = deps.statSync(root);
		if (!stat.isDirectory()) {
			log.warning(`health check storage failed: ${root} is not a directory`);
			return { status: "error", detail: "storage directory unavailable" };
		}
	} catch (err) {
		log.warning(
			`health check storage failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return { status: "error", detail: "storage directory unavailable" };
	}

	try {
		deps.accessSync(root, constants.R_OK | constants.W_OK);
	} catch (err) {
		log.warning(
			`health check storage not writable: ${err instanceof Error ? err.message : String(err)}`,
		);
		return { status: "error", detail: "storage directory not writable" };
	}

	const usage = deps.diskUsageBytes();
	if (usage === null) {
		log.warning("health check storage failed: statfs returned null");
		return { status: "error", detail: "storage filesystem unavailable" };
	}

	if (usage.total > 0 && usage.free <= 0) {
		log.warning("health check storage failed: storage disk full");
		return { status: "error", detail: "storage disk full" };
	}

	const lowThreshold = Math.min(
		LOW_DISK_CAP_BYTES,
		Math.floor(usage.total * LOW_DISK_FRACTION),
	);
	if (usage.total > 0 && usage.free < lowThreshold) {
		log.warning(
			`health check storage degraded: free=${usage.free} threshold=${lowThreshold}`,
		);
		return { status: "degraded", detail: "storage disk space low" };
	}

	return { status: "ok" };
}

function checkCrypto(state: AppState): HealthCheckResult {
	try {
		if (
			state.settings.secretKey.length > 0 &&
			getMasterKey(state.settings).length === 32
		) {
			return { status: "ok" };
		}
	} catch (err) {
		log.warning(
			`health check crypto failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return { status: "error", detail: "encryption key misconfigured" };
	}
	log.warning("health check crypto failed: invalid key length");
	return { status: "error", detail: "encryption key misconfigured" };
}

function checkUploads(state: AppState): HealthCheckResult {
	if (state.haltRegistry.activeUntil(null) !== null) {
		return { status: "degraded", detail: "uploads halted" };
	}
	return { status: "ok" };
}

/** Runs fast, read-only runtime checks for `/api/health` without leaking
 * host paths, raw error strings, disk sizes, or secrets. */
export async function runHealthCheck(
	state: AppState,
	deps?: HealthDeps,
): Promise<{ httpStatus: 200 | 503; body: HealthReport }> {
	let storage: HealthCheckResult;
	if (
		deps &&
		(deps.storageRoot ||
			deps.statSync ||
			deps.accessSync ||
			deps.diskUsageBytes)
	) {
		storage = checkStorageWithDeps({
			storageRoot: deps.storageRoot ?? storageRoot,
			statSync: deps.statSync ?? statSync,
			accessSync: deps.accessSync ?? accessSync,
			diskUsageBytes: deps.diskUsageBytes ?? diskUsageBytes,
		});
	} else {
		const probe = await state.storageAvailability.probe({ force: true });
		storage = probe.detail
			? { status: probe.status, detail: probe.detail }
			: { status: probe.status };
	}

	const checks = {
		database: checkDatabase(state),
		storage,
		crypto: checkCrypto(state),
		uploads: checkUploads(state),
	};

	if (state.shuttingDown) {
		return {
			httpStatus: 503,
			body: { status: "error", detail: "shutting down", checks },
		};
	}

	const all = Object.values(checks);
	if (all.some((c) => c.status === "error")) {
		return { httpStatus: 503, body: { status: "error", checks } };
	}
	if (all.some((c) => c.status === "degraded")) {
		return { httpStatus: 200, body: { status: "degraded", checks } };
	}
	return { httpStatus: 200, body: { status: "ok", checks } };
}

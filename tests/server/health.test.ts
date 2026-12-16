import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GLOBAL_SCOPE, userScope } from "../../server/src/cluster/halt.ts";
import { runHealthCheck } from "../../server/src/health.ts";
import { StorageAvailability } from "../../server/src/storage/availability.ts";
import { type Harness, makeHarness } from "./harness.ts";

let storageDir: string;
let prevStorageDir: string | undefined;
let h: Harness;

beforeAll(async () => {
	prevStorageDir = process.env.FILEUPLOAD_STORAGE;
	storageDir = mkdtempSync(join(tmpdir(), "fu-health-"));
	process.env.FILEUPLOAD_STORAGE = storageDir;
	h = await makeHarness();
});

afterEach(() => {
	process.env.FILEUPLOAD_STORAGE = storageDir;
	h.state.haltRegistry.reset();
	h.state.shuttingDown = false;
});

afterAll(() => {
	h.close();
	if (prevStorageDir === undefined) delete process.env.FILEUPLOAD_STORAGE;
	else process.env.FILEUPLOAD_STORAGE = prevStorageDir;
	rmSync(storageDir, { recursive: true, force: true });
});

describe("GET /api/health", () => {
	test("reports ok when database, storage, crypto, and uploads are healthy", async () => {
		const res = await h.request("/api/health");
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(await res.json()).toEqual({
			status: "ok",
			checks: {
				database: { status: "ok" },
				storage: { status: "ok" },
				crypto: { status: "ok" },
				uploads: { status: "ok" },
			},
		});
	});

	test("HEAD /api/health mirrors GET status and headers with an empty body", async () => {
		const okRes = await h.request("/api/health", { method: "HEAD" });
		expect(okRes.status).toBe(200);
		expect(okRes.headers.get("cache-control")).toBe("no-store");
		expect(await okRes.text()).toBe("");

		h.state.shuttingDown = true;
		const downRes = await h.request("/api/health", { method: "HEAD" });
		expect(downRes.status).toBe(503);
		expect(downRes.headers.get("cache-control")).toBe("no-store");
		expect(await downRes.text()).toBe("");
	});

	test("returns 503 when storage directory is missing without leaking the path", async () => {
		const missing = join(storageDir, "does-not-exist");
		process.env.FILEUPLOAD_STORAGE = missing;

		const res = await h.request("/api/health");
		expect(res.status).toBe(503);
		const body = (await res.json()) as {
			status: string;
			checks: Record<string, { status: string; detail?: string }>;
		};
		expect(body.status).toBe("error");
		expect(body.checks.storage).toEqual({
			status: "error",
			detail: "storage directory unavailable",
		});
		expect(JSON.stringify(body)).not.toContain(missing);
	});

	test("returns 503 when storage path is a file instead of a directory", async () => {
		const filePath = join(storageDir, "not-a-dir");
		writeFileSync(filePath, "data");
		process.env.FILEUPLOAD_STORAGE = filePath;

		const res = await h.request("/api/health");
		expect(res.status).toBe(503);
		const body = (await res.json()) as {
			status: string;
			checks: Record<string, { status: string; detail?: string }>;
		};
		expect(body.status).toBe("error");
		expect(body.checks.storage).toEqual({
			status: "error",
			detail: "storage directory unavailable",
		});
	});

	test("returns 503 when the database is closed without leaking internal errors", async () => {
		const isolated = await makeHarness();
		isolated.db.close();
		try {
			const res = await isolated.request("/api/health");
			expect(res.status).toBe(503);
			const body = (await res.json()) as {
				status: string;
				checks: Record<string, { status: string; detail?: string }>;
			};
			expect(body.status).toBe("error");
			expect(body.checks.database).toEqual({
				status: "error",
				detail: "database unavailable",
			});
		} finally {
			try {
				isolated.close();
			} catch {
				// db already closed above
			}
		}
	});

	test("returns 503 when core database schema is missing", async () => {
		const isolated = await makeHarness();
		try {
			isolated.db.run("PRAGMA foreign_keys = OFF");
			isolated.db.run("DROP TABLE users");
			const res = await isolated.request("/api/health");
			expect(res.status).toBe(503);
			const body = (await res.json()) as {
				status: string;
				checks: Record<string, { status: string; detail?: string }>;
			};
			expect(body.status).toBe("error");
			expect(body.checks.database).toEqual({
				status: "error",
				detail: "database schema unavailable",
			});
		} finally {
			isolated.close();
		}
	});

	test("returns 503 when encryption key is misconfigured", async () => {
		const isolated = await makeHarness({ masterKeyB64: "c2hvcnQ=" });
		try {
			const res = await isolated.request("/api/health");
			expect(res.status).toBe(503);
			const body = (await res.json()) as {
				status: string;
				checks: Record<string, { status: string; detail?: string }>;
			};
			expect(body.status).toBe("error");
			expect(body.checks.crypto).toEqual({
				status: "error",
				detail: "encryption key misconfigured",
			});
		} finally {
			isolated.close();
		}
	});

	test("returns 200 degraded when a global upload halt is active", async () => {
		h.state.haltRegistry.setTtl(GLOBAL_SCOPE, 60);

		const res = await h.request("/api/health");
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			status: string;
			checks: Record<string, { status: string; detail?: string }>;
		};
		expect(body.status).toBe("degraded");
		expect(body.checks.uploads).toEqual({
			status: "degraded",
			detail: "uploads halted",
		});
	});

	test("stays 200 ok for user-scoped upload halts", async () => {
		h.state.haltRegistry.setTtl(userScope(1), 60);

		const res = await h.request("/api/health");
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			status: string;
			checks: Record<string, { status: string; detail?: string }>;
		};
		expect(body.status).toBe("ok");
		expect(body.checks.uploads).toEqual({ status: "ok" });
	});

	test("returns 503 when the server is shutting down", async () => {
		h.state.shuttingDown = true;

		const res = await h.request("/api/health");
		expect(res.status).toBe(503);
		const body = (await res.json()) as {
			status: string;
			detail?: string;
		};
		expect(body.status).toBe("error");
		expect(body.detail).toBe("shutting down");
	});
});

describe("runHealthCheck storage edge cases", () => {
	test("reports error when storage directory is not writable", async () => {
		const res = await runHealthCheck(h.state, {
			storageRoot: () => storageDir,
			statSync,
			accessSync: () => {
				throw new Error("EACCES: permission denied");
			},
			diskUsageBytes: () => ({ total: 10_000_000_000, free: 5_000_000_000 }),
		});
		expect(res.httpStatus).toBe(503);
		expect(res.body.status).toBe("error");
		expect(res.body.checks.storage).toEqual({
			status: "error",
			detail: "storage directory not writable",
		});
	});

	test("reports error when diskUsageBytes returns null", async () => {
		const res = await runHealthCheck(h.state, {
			storageRoot: () => storageDir,
			statSync,
			accessSync: () => {},
			diskUsageBytes: () => null,
		});
		expect(res.httpStatus).toBe(503);
		expect(res.body.status).toBe("error");
		expect(res.body.checks.storage).toEqual({
			status: "error",
			detail: "storage filesystem unavailable",
		});
	});

	test("reports error when storage disk is full", async () => {
		const res = await runHealthCheck(h.state, {
			storageRoot: () => storageDir,
			statSync,
			accessSync: () => {},
			diskUsageBytes: () => ({ total: 1000, free: 0 }),
		});
		expect(res.httpStatus).toBe(503);
		expect(res.body.status).toBe("error");
		expect(res.body.checks.storage).toEqual({
			status: "error",
			detail: "storage disk full",
		});
	});

	test("reports degraded 200 when storage disk space is low", async () => {
		const res = await runHealthCheck(h.state, {
			storageRoot: () => storageDir,
			statSync,
			accessSync: () => {},
			diskUsageBytes: () => ({
				total: 10 * 1024 ** 3,
				free: 10 * 1024 ** 2,
			}),
		});
		expect(res.httpStatus).toBe(200);
		expect(res.body.status).toBe("degraded");
		expect(res.body.checks.storage).toEqual({
			status: "degraded",
			detail: "storage disk space low",
		});
	});

	test("hung storage probe times out without hanging and coalesces concurrent requests", async () => {
		const isolated = await makeHarness();
		let statCalls = 0;
		isolated.state.storageAvailability.dispose();
		isolated.state.storageAvailability = new StorageAvailability({
			storageRoot: () => storageDir,
			stat: () => {
				statCalls += 1;
				return new Promise(() => {});
			},
			probeTimeoutMs: 40,
			recoveryIntervalMs: 0,
		});
		try {
			const started = performance.now();
			const [r1, r2, r3] = await Promise.all([
				isolated.request("/api/health"),
				isolated.request("/api/health"),
				isolated.request("/api/health"),
			]);
			const elapsed = performance.now() - started;
			expect(elapsed).toBeLessThan(1000);
			expect(statCalls).toBe(1);
			for (const res of [r1, r2, r3]) {
				expect(res.status).toBe(503);
				const body = (await res.json()) as {
					status: string;
					checks: Record<string, { status: string; detail?: string }>;
				};
				expect(body.status).toBe("error");
				expect(body.checks.storage).toEqual({
					status: "error",
					detail: "storage probe timed out",
				});
			}
		} finally {
			isolated.close();
		}
	});
});

import { copyFileSync, existsSync, readdirSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import type { Express, Request, Response } from "express";
import { buildFrontend, OUT_DIR } from "../../build.ts";
import { getLogger } from "./logging.ts";
import { SPA_DIR } from "./spa.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");

const log = getLogger("app.dev");

export const DEV_RELOAD_ENDPOINT = "/api/__dev/reload";
export const DEV_RELOAD_SCRIPT_PATH = "/__dev/live-reload.js";

/**
 * Client-side live-reload listener served as an external same-origin script so
 * the strict `script-src 'self'` CSP needs no `'unsafe-inline'` exception.
 *
 * - CSS-only builds swap `<link rel="stylesheet">` tags in place (no page reset).
 * - JS/HTML builds reload the window.
 * - If the backend restarts (`bun --watch`), `EventSource` drops and reconnects;
 *   seeing a fresh `bootId` on reconnect reloads the page automatically.
 */
const CLIENT_SCRIPT = `(() => {
  if (typeof window === "undefined" || typeof EventSource === "undefined") return;
  let bootId = null;
  let buildSeq = null;
  let es = null;
  let retryTimer = null;

  function swapStylesheets(hrefs) {
    if (!Array.isArray(hrefs) || hrefs.length === 0) return false;
    const links = Array.from(document.querySelectorAll('link[rel="stylesheet"]'));
    if (links.length === 0) return false;
    const stamp = Date.now();
    const target = hrefs[0] + "?t=" + stamp;
    const current = links[0];
    const next = current.cloneNode();
    next.href = target;
    next.addEventListener("load", () => {
      for (const old of links) {
        if (old !== next) old.remove();
      }
    }, { once: true });
    current.parentNode.insertBefore(next, current.nextSibling);
    return true;
  }

  function connect() {
    if (es) es.close();
    es = new EventSource(${JSON.stringify(DEV_RELOAD_ENDPOINT)});
    es.addEventListener("hello", (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (bootId !== null && data.bootId !== bootId) {
          window.location.reload();
          return;
        }
        bootId = data.bootId;
        if (buildSeq !== null && data.seq !== buildSeq) {
          window.location.reload();
          return;
        }
        buildSeq = data.seq;
      } catch {}
    });
    es.addEventListener("reload", (ev) => {
      try {
        const data = JSON.parse(ev.data);
        buildSeq = data.seq;
        if (data.kind === "css" && swapStylesheets(data.cssHrefs)) {
          console.debug("[dev] CSS hot-swapped");
          return;
        }
      } catch {}
      window.location.reload();
    });
    es.onerror = () => {
      es.close();
      es = null;
      if (retryTimer === null) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          connect();
        }, 500);
      }
    };
  }

  connect();
})();
`;

export interface DevLiveReloadController {
	readonly scriptPath: string;
	mount(app: Express): void;
	dispose(): void;
}

interface ReloadPayload {
	seq: number;
	kind: "css" | "full";
	cssHrefs: string[];
}

function readAssetSnapshot(dir: string): {
	js: Set<string>;
	css: Set<string>;
} {
	const js = new Set<string>();
	const css = new Set<string>();
	const assetsDir = `${dir}/assets`;
	if (!existsSync(assetsDir)) return { js, css };
	for (const name of readdirSync(assetsDir)) {
		if (name.endsWith(".js")) js.add(name);
		else if (name.endsWith(".css")) css.add(name);
	}
	return { js, css };
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
	if (a.size !== b.size) return false;
	for (const item of a) {
		if (!b.has(item)) return false;
	}
	return true;
}

/**
 * Removes stale `.br` / `.gz` precompressed siblings in `dist/assets/` so dev
 * rebuilds never serve an outdated compressed copy alongside a freshly built
 * uncompressed asset.
 */
function stripPrecompressedSiblings(dir: string): void {
	const assetsDir = `${dir}/assets`;
	if (!existsSync(assetsDir)) return;
	for (const name of readdirSync(assetsDir)) {
		if (name.endsWith(".br") || name.endsWith(".gz")) {
			try {
				rmSync(`${assetsDir}/${name}`);
			} catch {
				/* best effort */
			}
		}
	}
}

export async function startDevLiveReload(opts: {
	watchDirs: string[];
}): Promise<DevLiveReloadController> {
	const bootId = crypto.randomUUID();
	let seq = 0;
	const clients = new Set<Response>();
	let disposed = false;

	const broadcast = (event: string, data: unknown) => {
		const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
		for (const res of clients) {
			try {
				res.write(msg);
			} catch {
				clients.delete(res);
			}
		}
	};

	const runDevBuild = async (reason: string): Promise<ReloadPayload | null> => {
		const start = performance.now();
		const before = readAssetSnapshot(SPA_DIR);
		try {
			// Clear previous hashed assets so dist/assets doesn't accumulate hundreds
			// of stale chunks during a long dev session and CSS/JS diffs stay exact.
			const outAssets = join(OUT_DIR, "assets");
			if (existsSync(outAssets)) {
				rmSync(outAssets, { recursive: true, force: true });
			}
			await buildFrontend({ dev: true, quiet: true });
			const swSrc = join(REPO_ROOT, "public", "sw.js");
			if (existsSync(swSrc)) {
				copyFileSync(swSrc, join(OUT_DIR, "sw.js"));
			}
			stripPrecompressedSiblings(SPA_DIR);
			const after = readAssetSnapshot(SPA_DIR);
			seq += 1;
			const jsUnchanged = before.js.size > 0 && setsEqual(before.js, after.js);
			const cssChanged = !setsEqual(before.css, after.css);
			const kind: "css" | "full" = jsUnchanged && cssChanged ? "css" : "full";
			const cssHrefs = [...after.css].map((f) => `/assets/${f}`);
			const ms = (performance.now() - start).toFixed(0);
			log.info(
				`frontend rebuilt (${reason}) in ${ms}ms -> ${kind === "css" ? "CSS hot-swap" : "page reload"}`,
			);
			return { seq, kind, cssHrefs };
		} catch (err) {
			log.error(
				`frontend dev build failed: ${err instanceof Error ? err.message : String(err)}`,
			);
			return null;
		}
	};

	// Initial build on server boot so `bun run dev` always serves fresh code
	// right away, even on a clean checkout with no `dist/`.
	await runDevBuild("initial");

	let building = false;
	let queuedReason: string | null = null;
	let debounceTimer: ReturnType<typeof setTimeout> | null = null;

	const triggerBuild = (reason: string) => {
		if (disposed) return;
		if (building) {
			queuedReason = reason;
			return;
		}
		building = true;
		void (async () => {
			try {
				const payload = await runDevBuild(reason);
				if (payload && !disposed) {
					broadcast("reload", payload);
				}
			} finally {
				building = false;
				if (queuedReason && !disposed) {
					const next = queuedReason;
					queuedReason = null;
					triggerBuild(next);
				}
			}
		})();
	};

	const scheduleBuild = (filename: string) => {
		if (disposed) return;
		if (debounceTimer) clearTimeout(debounceTimer);
		debounceTimer = setTimeout(() => {
			debounceTimer = null;
			triggerBuild(filename);
		}, 60);
	};

	const watchers = opts.watchDirs
		.filter((dir) => existsSync(dir))
		.map((dir) =>
			watch(dir, { recursive: true }, (_event, filename) => {
				const name = filename ? String(filename) : dir;
				// Ignore editor swap/temp files
				if (
					name.endsWith("~") ||
					name.endsWith(".swp") ||
					name.endsWith(".tmp") ||
					name.includes(".DS_Store")
				) {
					return;
				}
				scheduleBuild(name);
			}),
		);

	const heartbeat = setInterval(() => {
		for (const res of clients) {
			try {
				res.write(": ping\n\n");
			} catch {
				clients.delete(res);
			}
		}
	}, 20_000);
	heartbeat.unref();

	return {
		scriptPath: DEV_RELOAD_SCRIPT_PATH,
		mount(app: Express) {
			app.get(DEV_RELOAD_SCRIPT_PATH, (_req: Request, res: Response) => {
				res.set({
					"Content-Type": "text/javascript; charset=utf-8",
					"Cache-Control": "no-store",
				});
				res.send(CLIENT_SCRIPT);
			});

			app.get(DEV_RELOAD_ENDPOINT, (req: Request, res: Response) => {
				res.set({
					"Content-Type": "text/event-stream; charset=utf-8",
					"Cache-Control": "no-store",
					Connection: "keep-alive",
					"X-Accel-Buffering": "no",
				});
				res.flushHeaders();
				res.write(`event: hello\ndata: ${JSON.stringify({ bootId, seq })}\n\n`);
				clients.add(res);
				const cleanup = () => {
					clients.delete(res);
				};
				req.on("close", cleanup);
				res.on("close", cleanup);
			});
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			if (debounceTimer) clearTimeout(debounceTimer);
			clearInterval(heartbeat);
			for (const w of watchers) {
				try {
					w.close();
				} catch {
					/* ignore */
				}
			}
			for (const res of clients) {
				try {
					res.end();
				} catch {
					/* ignore */
				}
			}
			clients.clear();
		},
	};
}

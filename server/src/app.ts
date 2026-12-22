import cookieParser from "cookie-parser";
import express, {
	type Express,
	type NextFunction,
	type Request,
	type Response,
} from "express";
import type { AppState } from "./appState.ts";
import type { DevLiveReloadController } from "./devReload.ts";
import { runHealthCheck } from "./health.ts";
import { HttpError } from "./httpError.ts";
import { getLogger } from "./logging.ts";
import { asyncHandler } from "./middleware/asyncHandler.ts";
import { httpsRedirect } from "./middleware/httpsRedirect.ts";
import { requestLogging } from "./middleware/requestLogging.ts";
import { securityHeaders } from "./middleware/securityHeaders.ts";
import { sentryTracing } from "./middleware/sentryTracing.ts";
import { accountRouter } from "./routes/account.ts";
import { adminRouter } from "./routes/admin.ts";
import { auditRouter } from "./routes/audit.ts";
import { authRouter } from "./routes/auth.ts";
import { adminClusterRouter, clusterRouter } from "./routes/cluster.ts";
import {
	adminDirectoriesRouter,
	directoriesRouter,
	publicDirectoriesRouter,
	publicDirectoryPageRouter,
} from "./routes/directories.ts";
import { docsRouter } from "./routes/docs.ts";
import { dropboxRouter } from "./routes/dropbox.ts";
import { adminFilesRouter, filesRouter, linksRouter } from "./routes/files.ts";
import { adminInvitesRouter, invitesRouter } from "./routes/invites.ts";
import { adminKeysRouter, keysRouter } from "./routes/keys.ts";
import { linkStatsRouter } from "./routes/linkStats.ts";
import { mediaRouter } from "./routes/media.ts";
import { mfaRouter } from "./routes/mfa.ts";
import { oauthPublicRouter, oauthRouter } from "./routes/oauth.ts";
import { publicPageRouter, publicRouter } from "./routes/public.ts";
import { remoteUploadRouter } from "./routes/remoteUpload.ts";
import { sentryTunnelRouter } from "./routes/sentryTunnel.ts";
import { adminTorrentsRouter, torrentsRouter } from "./routes/torrents.ts";
import { usersRouter } from "./routes/users.ts";
import { w2gRouter } from "./routes/w2g.ts";
import { webhooksRouter } from "./routes/webhooks.ts";
import { mountSpa, SERVER_ERROR_PAGE, sendErrorPage } from "./spa.ts";
import { BUILD_VERSION } from "./version.ts";

export interface CreateAppOptions {
	devReload?: DevLiveReloadController;
}

/** Mirrors app/main.py::create_app -- same middleware order, health check,
 * and same-origin static+SPA serving (no CORS, matching the FastAPI app). */
export function createApp(
	state: AppState,
	opts: CreateAppOptions = {},
): Express {
	const secure = state.settings.appEnv !== "dev";
	const app = express();

	app.use(sentryTracing());
	app.use(httpsRedirect(state.settings));
	app.use((_req, res, next) => {
		res.setHeader("X-Build-Version", BUILD_VERSION);
		next();
	});
	app.use(securityHeaders(secure));
	app.use(requestLogging(state));
	// Base64 .torrent uploads (routes/torrents.ts) inflate by 4/3 and are capped
	// at MAX_TORRENT_FILE_BYTES (2 MiB) -- this limit must stay comfortably above
	// that (2 MiB * 4/3 =~ 2.67 MiB) or valid uploads get rejected before the
	// route's own size check ever runs.
	// Before the JSON parser: envelopes are raw text and parsed by the route, and
	// Better Auth's toNodeHandler reads raw request streams on /api/auth/*.
	app.use("/api/sentry-tunnel", sentryTunnelRouter());
	app.use(cookieParser());
	app.use("/api/auth", authRouter(state));
	app.use(express.json({ limit: "8mb" }));

	app.get(
		"/api/health",
		asyncHandler(async (_req, res) => {
			const { httpStatus, body } = await runHealthCheck(state);
			res.setHeader("Cache-Control", "no-store");
			res.status(httpStatus).json(body);
		}),
	);

	// Every JSON/data-returning endpoint lives under /api/* so it can never
	// collide with an SPA client-side route (e.g. /files, /admin, /cluster are
	// both page routes and route prefixes here) -- see spaRoutes below.
	app.use("/api/invites", invitesRouter(state));
	app.use("/api/admin/invites", adminInvitesRouter(state));
	app.use("/api/account", accountRouter(state));
	app.use("/api/account/mfa", mfaRouter(state));
	// Session-authenticated OAuth management first, then the client-facing
	// machine surface (/token, /revoke, /userinfo, /metadata) -- the two mount at
	// the same prefix and their paths don't overlap.
	app.use("/api/oauth", oauthRouter(state));
	app.use("/api/oauth", oauthPublicRouter(state));
	app.use("/api/keys", keysRouter(state));
	app.use("/api/webhooks", webhooksRouter(state));
	app.use("/api/admin/keys", adminKeysRouter(state));
	app.use("/api/users", usersRouter(state));
	app.use("/api/audit", auditRouter(state));
	app.use("/api/files", filesRouter(state));
	app.use("/api/files", remoteUploadRouter(state));
	app.use("/api/admin/files", adminFilesRouter(state));
	app.use("/api/links", linksRouter(state));
	app.use("/api/link-stats", linkStatsRouter(state));
	app.use("/api/admin/directories", adminDirectoriesRouter(state));
	app.use("/api", directoriesRouter(state));
	app.use("/api", dropboxRouter(state));
	app.use("/api", docsRouter(state));
	app.use("/api/admin", adminRouter(state));
	app.use("/api/media", mediaRouter(state));
	app.use("/api/w2g", w2gRouter(state));
	app.use("/api/torrents", torrentsRouter(state));
	app.use("/api/admin/torrents", adminTorrentsRouter(state));
	app.use("/api/cluster", clusterRouter(state));
	app.use("/api/admin/cluster", adminClusterRouter(state));
	app.use("/api", publicRouter(state));
	app.use("/api", publicDirectoriesRouter(state));
	if (opts.devReload) {
		opts.devReload.mount(app);
	}
	// Unprefixed: these are the actual browser-facing share URLs, and must be
	// reachable at /file/:slug and /d/:slug directly (not /api/...) so a
	// link-preview crawler's request gets the meta-tag-injected shell instead
	// of falling through to mountSpa's plain one.
	app.use(publicPageRouter(state));
	app.use(publicDirectoryPageRouter(state));

	// Static assets + the SPA fallback for every client-side route. Mounted last
	// so it can never shadow an API router, and it hands unknown /api/* paths
	// straight through to the JSON 404 below.
	mountSpa(app);

	// An unknown API path is a 404 in the same shape as every other API error --
	// never the SPA shell, which would make a typo'd endpoint look like a 200.
	app.use("/api", (_req: Request, res: Response) => {
		res.status(404).json({ detail: "not found" });
	});

	// Converts thrown HttpError into FastAPI-style {detail} JSON; anything else
	// is logged with its stack and returned as an opaque 500.
	const errorLog = getLogger("app.error");
	app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
		if (err instanceof HttpError) {
			res.status(err.status).json({ detail: err.detail });
			return;
		}
		// body-parser's own errors (thrown before any route handler runs) --
		// surface these as normal 4xxs instead of falling through to the 500 below.
		if (err && typeof err === "object" && "type" in err) {
			if (err.type === "entity.too.large") {
				res.status(413).json({ detail: "request body too large" });
				return;
			}
			if (err.type === "entity.parse.failed") {
				res.status(400).json({ detail: "invalid JSON body" });
				return;
			}
		}
		errorLog.error(
			`unhandled error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
		);
		// Headers already flushed (a streamed download that died mid-body) --
		// there is no status left to set, so drop the connection rather than
		// appending an error page to a half-written file.
		if (res.headersSent) {
			res.destroy();
			return;
		}
		// A page request gets the error page; an API call gets {detail}.
		// sendErrorPage picks between them on Accept.
		if (!req.path.startsWith("/api/")) {
			sendErrorPage(res, SERVER_ERROR_PAGE);
			return;
		}
		res.status(500).json({ detail: "internal server error" });
	});

	return app;
}

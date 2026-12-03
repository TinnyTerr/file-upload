import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { AppState } from "../appState.ts";
import { recordAudit } from "../audit.ts";
import {
	type ApiKeyRow,
	isUserBanned,
	type OauthTokenRow,
	type UserRow,
} from "../db/rows.ts";
import {
	ensurePermissions,
	hasPermission,
	missingRequiredCredential,
	type PermissionFlag,
} from "../permissions.ts";
import { present } from "../present.ts";
import { bindOrReject, hashKey } from "../security/apiKeys.ts";
import { csrfMatches } from "../security/csrf.ts";
import {
	ACCESS_TOKEN_PREFIX,
	findLiveToken,
	parseScope,
	SCOPES,
	touchToken,
} from "../security/oauth.ts";
import { checkRateLimit } from "../security/rateLimit.ts";
import { COOKIE_NAME } from "../security/sessions.ts";
import { clientIp } from "./auth.ts";
import { deny, logDeny } from "./deny.ts";

/** Applies a rate-limit check and sets the usual `X-RateLimit-*` headers.
 * Returns false (and has already written a 429) when the identifier is over
 * its limit -- callers just need to `return` in that case. */
function applyRateLimit(
	state: AppState,
	req: Request,
	res: Response,
	identifier: string,
	limitPerMin: number | null,
): boolean {
	const result = checkRateLimit(identifier, limitPerMin ?? undefined);
	res.set({
		"X-RateLimit-Limit": String(result.limit),
		"X-RateLimit-Remaining": String(result.remaining),
		"X-RateLimit-Reset": String(result.resetAt),
	});
	if (!result.allowed) {
		res.set("Retry-After", "60");
		logDeny(
			state,
			req,
			429,
			`rate limit ${result.limit}/min exceeded for ${identifier}`,
		);
		res.status(429).json({ detail: "rate limit exceeded" });
		return false;
	}
	return true;
}

declare module "express-serve-static-core" {
	interface Request {
		currentUser?: UserRow;
		apiKey?: ApiKeyRow;
		oauthToken?: OauthTokenRow;
	}
}

/** The 403 an account gets when `require_mfa`/`require_passkey` is set but the
 * matching credential isn't enrolled yet. Same shape as the
 * must_change_credentials block: everything is refused except the one surface
 * that lets the account fix itself -- here the enrollment routes under
 * /api/account/mfa, which authenticate with `requireSession` rather than
 * `requireActiveUser` and so never reach this gate. */
export function enrollmentBlock(
	state: AppState,
	req: Request,
	res: Response,
	missing: "passkey" | "mfa",
): void {
	logDeny(
		state,
		req,
		403,
		`${missing} enrollment required before any other route`,
	);
	res.status(403).json({
		detail:
			missing === "passkey"
				? "passkey enrollment required"
				: "mfa enrollment required",
	});
}

/** Mirrors app/deps.py::require_active_user. Resolves the session cookie if
 * requireSession hasn't already, loads the user, and rejects accounts still
 * on their one-time bootstrap credentials or missing a required second
 * factor. */
export function requireActiveUser(state: AppState): RequestHandler {
	return (req: Request, res: Response, next: NextFunction): void => {
		if (!req.sessionRow) {
			const cookieValue = req.cookies?.[COOKIE_NAME] as string | undefined;
			const row = state.sessionManager.resolve(state.db, cookieValue);
			if (!row) {
				deny(
					state,
					req,
					res,
					401,
					"not authenticated",
					"no valid session cookie",
				);
				return;
			}
			req.sessionRow = row;
		}
		res.setHeader("X-CSRF-Token", req.sessionRow.csrf_token);
		const user = state.db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
			$id: req.sessionRow.user_id,
		});
		if (!user) {
			deny(
				state,
				req,
				res,
				401,
				"not authenticated",
				"session user no longer exists",
			);
			return;
		}
		if (isUserBanned(user)) {
			deny(
				state,
				req,
				res,
				403,
				user.ban_reason || "account suspended",
				"session user is banned",
			);
			return;
		}
		if (user.must_change_credentials) {
			deny(
				state,
				req,
				res,
				403,
				"must change credentials",
				"account must change bootstrap credentials",
			);
			return;
		}
		const missing = missingRequiredCredential(state.db, user);
		if (missing) {
			enrollmentBlock(state, req, res, missing);
			return;
		}
		req.currentUser = user;
		next();
	};
}

/** Mirrors app/deps.py::require_master. */
export function requireMaster(state: AppState): RequestHandler {
	const active = requireActiveUser(state);
	return (req, res, next) => {
		active(req, res, () => {
			if (present(req.currentUser).role !== "master") {
				deny(state, req, res, 403, "master only", "master role required");
				return;
			}
			next();
		});
	};
}

/** Mirrors app/deps.py::require_permission(name). */
export function requirePermission(
	state: AppState,
	name: PermissionFlag,
): RequestHandler {
	const active = requireActiveUser(state);
	return (req, res, next) => {
		active(req, res, () => {
			const user = present(req.currentUser);
			const perm = ensurePermissions(state.db, user.id, {
				master: user.role === "master",
			});
			if (!hasPermission(perm, name)) {
				deny(
					state,
					req,
					res,
					403,
					"permission denied",
					"permission flag not held",
				);
				return;
			}
			next();
		});
	};
}

function resolveApiKey(
	state: AppState,
	req: Request,
	res: Response,
): ApiKeyRow | null {
	const header = req.header("authorization") ?? "";
	const raw = header.slice("Bearer ".length).trim();
	if (!raw) {
		deny(state, req, res, 401, "missing api key", "empty bearer value");
		return null;
	}
	const apiKey = state.db.get<ApiKeyRow>(
		"SELECT * FROM api_keys WHERE key_hash = $hash AND active = 1",
		{
			$hash: hashKey(raw),
		},
	);
	if (!apiKey) {
		deny(
			state,
			req,
			res,
			401,
			"invalid api key",
			"api key unknown or inactive",
		);
		return null;
	}
	const ip = clientIp(state, req);
	if (!bindOrReject(state.db, apiKey, ip)) {
		recordAudit(state.db, {
			actor: `apikey:${apiKey.id}`,
			action: "apikey.ip_rejected",
			target: `apikey:${apiKey.id}`,
			ip,
		});
		logDeny(
			state,
			req,
			403,
			`api key ${apiKey.id} bound to ${apiKey.bound_ip}, presented from ${ip}`,
		);
		res.status(403).json({ detail: "api key ip mismatch" });
		return null;
	}
	if (
		!applyRateLimit(
			state,
			req,
			res,
			`apikey:${apiKey.id}`,
			apiKey.rate_limit_per_min,
		)
	) {
		return null;
	}
	return apiKey;
}

/** Resolves an OAuth access token presented as `Authorization: Bearer fuo_...`
 * and checks it carries `scope`.
 *
 * The scope is *not* the last word on what the token may do: the permission
 * flag the scope maps to is re-checked against the user's live permissions on
 * every request, so revoking (say) can_upload immediately neuters every
 * outstanding token carrying files:write, without having to hunt them down. */
function resolveOauthBearer(
	state: AppState,
	req: Request,
	res: Response,
	scope: string,
): UserRow | null {
	const db = state.db;
	const raw = (req.header("authorization") ?? "")
		.slice("Bearer ".length)
		.trim();
	const token = findLiveToken(db, raw, "access");
	if (!token) {
		deny(
			state,
			req,
			res,
			401,
			"invalid or expired access token",
			"oauth token unknown, expired or revoked",
		);
		return null;
	}
	// Keyed per-token rather than per-client: a token is the credential that
	// was actually presented, and it dies at expiry/refresh on its own, so the
	// bucket never needs a separate cleanup tied to client lifecycle.
	if (!applyRateLimit(state, req, res, `oauth:${token.id}`, null)) {
		return null;
	}
	if (!parseScope(token.scope).includes(scope)) {
		logDeny(
			state,
			req,
			403,
			`oauth token ${token.id} (scope "${token.scope}") lacks ${scope}`,
		);
		res
			.status(403)
			.json({ detail: `token is missing required scope: ${scope}` });
		return null;
	}
	const user = db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
		$id: token.user_id,
	});
	if (!user || user.must_change_credentials || isUserBanned(user)) {
		deny(
			state,
			req,
			res,
			401,
			"invalid access token subject",
			"oauth token subject missing or must change credentials",
		);
		return null;
	}
	const missing = missingRequiredCredential(db, user);
	if (missing) {
		enrollmentBlock(state, req, res, missing);
		return null;
	}
	const flag = SCOPES[scope] ?? null;
	if (flag && user.role !== "master") {
		const perm = ensurePermissions(db, user.id, {
			master: user.role === "master",
		});
		if (!hasPermission(perm, flag)) {
			deny(
				state,
				req,
				res,
				403,
				"permission denied",
				"oauth scope's permission flag not held by user",
			);
			return null;
		}
	}
	touchToken(db, token);
	req.oauthToken = token;
	req.currentUser = user;
	return user;
}

/** True when the Bearer value is an OAuth access token rather than an API key.
 * API keys carry no prefix, so the prefix is what disambiguates the two
 * credential tables without probing both. */
function isOauthBearer(req: Request): boolean {
	const header = req.header("authorization") ?? "";
	return header.startsWith(`Bearer ${ACCESS_TOKEN_PREFIX}`);
}

/** Bearer-only guard for endpoints that exist purely for OAuth clients
 * (routes/oauth.ts's /userinfo). */
export function requireOauthScope(
	state: AppState,
	scope: string,
): RequestHandler {
	return (req: Request, res: Response, next: NextFunction): void => {
		if (!isOauthBearer(req)) {
			deny(
				state,
				req,
				res,
				401,
				"missing oauth access token",
				"bearer is not an oauth access token",
			);
			return;
		}
		if (!resolveOauthBearer(state, req, res, scope)) return;
		next();
	};
}

/** Best-effort OAuth identification for endpoints that serve signed-out
 * visitors too (routes/media.ts's public library). Returns null instead of
 * writing a response, so an absent or bad token simply means "not signed in". */
export function optionalOauthViewer(
	state: AppState,
	req: Request,
	scope: string,
): UserRow | null {
	if (!isOauthBearer(req)) return null;
	const raw = (req.header("authorization") ?? "")
		.slice("Bearer ".length)
		.trim();
	const token = findLiveToken(state.db, raw, "access");
	if (!token || !parseScope(token.scope).includes(scope)) return null;
	const user = state.db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
		$id: token.user_id,
	});
	if (
		!user ||
		isUserBanned(user) ||
		user.must_change_credentials ||
		missingRequiredCredential(state.db, user)
	)
		return null;
	touchToken(state.db, token);
	req.oauthToken = token;
	return user;
}

/** Session cookie OR an OAuth access token carrying `scope`.
 *
 * GET-only: the session branch performs no CSRF check (matching
 * requireReadUser's reasoning -- CSRF exists to stop cross-site *writes*), and
 * an OAuth token isn't ambient credentials, so it can't be ridden cross-site
 * either. API keys are deliberately not accepted here: which routes they reach
 * is existing behaviour, and this middleware is only about extending OAuth. */
export function requireScopeOrSession(
	state: AppState,
	scope: string,
): RequestHandler {
	const session = requireActiveUser(state);
	return (req: Request, res: Response, next: NextFunction): void => {
		if (isOauthBearer(req)) {
			if (!resolveOauthBearer(state, req, res, scope)) return;
			next();
			return;
		}
		session(req, res, next);
	};
}

/** Mirrors app/deps.py::get_upload_user: session+CSRF auth OR Bearer API key /
 * OAuth access token; either way the user must hold can_upload. */
export function getUploadUser(state: AppState): RequestHandler {
	return (req: Request, res: Response, next: NextFunction): void => {
		const db = state.db;
		const authHeader = req.header("authorization") ?? "";
		if (isOauthBearer(req)) {
			if (!resolveOauthBearer(state, req, res, "files:write")) return;
			next();
			return;
		}
		if (authHeader.startsWith("Bearer ")) {
			const apiKey = resolveApiKey(state, req, res);
			if (!apiKey) return;
			const user = db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
				$id: apiKey.owner_id,
			});
			if (!user || user.must_change_credentials || isUserBanned(user)) {
				deny(
					state,
					req,
					res,
					401,
					"invalid api key owner",
					"api key owner missing or must change credentials",
				);
				return;
			}
			const missing = missingRequiredCredential(db, user);
			if (missing) {
				enrollmentBlock(state, req, res, missing);
				return;
			}
			const perm = ensurePermissions(db, user.id, {
				master: user.role === "master",
			});
			if (!hasPermission(perm, "can_upload")) {
				deny(
					state,
					req,
					res,
					403,
					"permission denied",
					"can_upload not held (api key owner)",
				);
				return;
			}
			req.apiKey = apiKey;
			req.currentUser = user;
			next();
			return;
		}

		const cookieValue = req.cookies?.[COOKIE_NAME] as string | undefined;
		const row = state.sessionManager.resolve(db, cookieValue);
		if (!row) {
			deny(
				state,
				req,
				res,
				401,
				"not authenticated",
				"no valid session cookie",
			);
			return;
		}
		if (!csrfMatches(req.header("x-csrf-token"), row)) {
			deny(
				state,
				req,
				res,
				403,
				"invalid or missing CSRF token",
				"CSRF token missing or mismatched",
			);
			return;
		}
		const user = db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
			$id: row.user_id,
		});
		if (!user || user.must_change_credentials || isUserBanned(user)) {
			deny(
				state,
				req,
				res,
				401,
				"not authenticated",
				"session user missing or must change credentials",
			);
			return;
		}
		const missing = missingRequiredCredential(db, user);
		if (missing) {
			enrollmentBlock(state, req, res, missing);
			return;
		}
		const perm = ensurePermissions(db, user.id, {
			master: user.role === "master",
		});
		if (!hasPermission(perm, "can_upload")) {
			deny(
				state,
				req,
				res,
				403,
				"permission denied",
				"can_upload not held (session user)",
			);
			return;
		}
		req.sessionRow = row;
		req.currentUser = user;
		next();
	};
}

/** Read-only sibling of getUploadUser: Bearer API key OR session cookie, with
 * no permission and no CSRF check. Safe to use on GETs only -- CSRF exists to
 * stop cross-site *writes*, and demanding the header here would lock out plain
 * `fetch`/curl callers that legitimately hold a session. */
export function requireReadUser(state: AppState): RequestHandler {
	return (req: Request, res: Response, next: NextFunction): void => {
		const db = state.db;
		const authHeader = req.header("authorization") ?? "";
		if (isOauthBearer(req)) {
			if (!resolveOauthBearer(state, req, res, "files:read")) return;
			next();
			return;
		}
		if (authHeader.startsWith("Bearer ")) {
			const apiKey = resolveApiKey(state, req, res);
			if (!apiKey) return;
			const user = db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
				$id: apiKey.owner_id,
			});
			if (!user || user.must_change_credentials || isUserBanned(user)) {
				deny(
					state,
					req,
					res,
					401,
					"invalid api key owner",
					"api key owner missing or must change credentials",
				);
				return;
			}
			const keyOwnerMissing = missingRequiredCredential(db, user);
			if (keyOwnerMissing) {
				enrollmentBlock(state, req, res, keyOwnerMissing);
				return;
			}
			req.apiKey = apiKey;
			req.currentUser = user;
			next();
			return;
		}

		const cookieValue = req.cookies?.[COOKIE_NAME] as string | undefined;
		const row = state.sessionManager.resolve(db, cookieValue);
		if (!row) {
			deny(
				state,
				req,
				res,
				401,
				"not authenticated",
				"no valid session cookie",
			);
			return;
		}
		const user = db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
			$id: row.user_id,
		});
		if (!user || user.must_change_credentials || isUserBanned(user)) {
			deny(
				state,
				req,
				res,
				401,
				"not authenticated",
				"session user missing or must change credentials",
			);
			return;
		}
		const missing = missingRequiredCredential(db, user);
		if (missing) {
			enrollmentBlock(state, req, res, missing);
			return;
		}
		req.sessionRow = row;
		req.currentUser = user;
		next();
	};
}

/** Mirrors app/deps.py::require_api_key (Bearer-only auth). */
export function requireApiKey(state: AppState): RequestHandler {
	return (req: Request, res: Response, next: NextFunction): void => {
		const header = req.header("authorization") ?? "";
		if (!header.startsWith("Bearer ")) {
			deny(state, req, res, 401, "missing api key", "no bearer header");
			return;
		}
		const apiKey = resolveApiKey(state, req, res);
		if (!apiKey) return;
		req.apiKey = apiKey;
		next();
	};
}

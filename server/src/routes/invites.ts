import { randomUUID } from "node:crypto";
import { Router } from "express";
import type { AppState } from "../appState.ts";
import { recordAudit } from "../audit.ts";
import {
	type InviteCodeRow,
	isSyntheticEmail,
	publicUserEmail,
	syntheticEmailFor,
	type UserRow,
} from "../db/rows.ts";
import { HttpError } from "../httpError.ts";
import { asyncHandler } from "../middleware/asyncHandler.ts";
import { clientCountry, clientIp, requireSession } from "../middleware/auth.ts";
import { requireMaster } from "../middleware/deps.ts";
import { present } from "../present.ts";
import {
	authRequestContext,
	fromNodeHeaders,
	isDiscordEnabled,
} from "../security/betterAuth.ts";
import { requireCsrf } from "../security/csrf.ts";
import {
	createInviteCode,
	INVITE_COOKIE_NAME,
	inviteCookieParams,
	resolveInviteTicket,
	signInviteTicket,
	unsealInviteCode,
	validateInviteCode,
} from "../security/invites.ts";
import { COOKIE_NAME } from "../security/sessions.ts";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function serializeInvite(state: AppState, row: InviteCodeRow) {
	return {
		id: row.id,
		code: unsealInviteCode(state, row),
		label: row.label,
		role: row.role,
		can_upload: !!row.can_upload,
		quota_bytes: row.quota_bytes,
		max_uses: row.max_uses,
		use_count: row.use_count,
		active: !!row.active,
		expires_at: row.expires_at,
		created_by_id: row.created_by_id,
		created_at: row.created_at,
		last_used_at: row.last_used_at,
	};
}

/** Public invite verification + account creation endpoints (`/api/invites`).
 * Invite codes are validated completely outwith Better Auth before any signup
 * or OAuth user creation is permitted. */
export function invitesRouter(state: AppState): Router {
	const router = Router();
	const secure = state.settings.appEnv !== "dev";

	router.post("/verify", (req, res) => {
		const ip = clientIp(state, req);
		if (!state.lockout.checkLoginAllowed(state.db, `invite:${ip}`, ip)) {
			res.status(429).json({ detail: "too many attempts, try later" });
			return;
		}
		const rawCode =
			typeof req.body?.code === "string" ? req.body.code.trim() : "";
		if (!rawCode) {
			res.status(422).json({ detail: "invite code required" });
			return;
		}
		try {
			const row = validateInviteCode(state, rawCode);
			const ticket = signInviteTicket(state.settings.secretKey, row);
			res.cookie(INVITE_COOKIE_NAME, ticket, inviteCookieParams(secure));
			res.json({
				valid: true,
				role: row.role,
				expires_at: row.expires_at,
				discord_enabled: isDiscordEnabled(state),
			});
		} catch (err) {
			state.lockout.recordFailure(state.db, `invite:${ip}`, "ip");
			if (err instanceof HttpError) {
				res.status(err.status).json({ detail: err.detail });
				return;
			}
			throw err;
		}
	});

	router.post(
		"/register",
		asyncHandler(async (req, res) => {
			const ip = clientIp(state, req);
			if (!state.lockout.checkLoginAllowed(state.db, `invite:${ip}`, ip)) {
				res.status(429).json({ detail: "too many attempts, try later" });
				return;
			}

			const body = req.body ?? {};
			const rawCode =
				typeof body.invite_code === "string" ? body.invite_code.trim() : "";
			const username =
				typeof body.username === "string" ? body.username.trim() : "";
			const password = typeof body.password === "string" ? body.password : "";
			const rawEmail =
				typeof body.email === "string" ? body.email.trim().toLowerCase() : "";

			// 1. Validate the invite code outwith Better Auth (either from body or signed cookie).
			let inviteRow: InviteCodeRow | null = null;
			if (rawCode) {
				try {
					inviteRow = validateInviteCode(state, rawCode);
				} catch (err) {
					state.lockout.recordFailure(state.db, `invite:${ip}`, "ip");
					if (err instanceof HttpError) {
						res.status(err.status).json({ detail: err.detail });
						return;
					}
					throw err;
				}
			} else {
				inviteRow = resolveInviteTicket(
					state,
					req.cookies?.[INVITE_COOKIE_NAME] as string | undefined,
				);
				if (!inviteRow) {
					res.status(403).json({
						detail: "a valid invite code is required to create an account",
					});
					return;
				}
			}

			// 2. Validate username, password, and optional email before touching Better Auth.
			if (!username || username.length > 64) {
				res
					.status(400)
					.json({ detail: "username must be between 1 and 64 characters" });
				return;
			}
			if (password.length < 12) {
				res
					.status(400)
					.json({ detail: "password must be at least 12 characters" });
				return;
			}
			if (
				state.db.get<{ id: number }>(
					"SELECT id FROM users WHERE username = $u",
					{ $u: username },
				)
			) {
				res.status(409).json({ detail: "username taken" });
				return;
			}

			const hasRealEmail = rawEmail.length > 0;
			if (hasRealEmail) {
				if (!EMAIL_RE.test(rawEmail) || isSyntheticEmail(rawEmail)) {
					res.status(400).json({ detail: "invalid email address" });
					return;
				}
				if (
					state.db.get<{ id: number }>(
						"SELECT id FROM users WHERE LOWER(email) = $e",
						{ $e: rawEmail },
					)
				) {
					res.status(409).json({ detail: "email already in use" });
					return;
				}
			}

			const effectiveEmail = hasRealEmail
				? rawEmail
				: syntheticEmailFor(randomUUID());

			// 3. Delegate credential & session creation to Better Auth, passing the
			// pre-validated invite row through AsyncLocalStorage so user.create.before
			// consumes it atomically inside the user creation step.
			const countryCode = clientCountry(state, req);
			const baRes = await authRequestContext.run(
				{
					ip,
					countryCode,
					path: "/sign-up/email",
					validatedInvite: inviteRow,
					syntheticEmail: !hasRealEmail,
					clearInviteCookie: () => {
						res.clearCookie(INVITE_COOKIE_NAME, { path: "/" });
					},
				},
				() =>
					state.betterAuth.api.signUpEmail({
						body: {
							username,
							name: username,
							email: effectiveEmail,
							password,
						},
						headers: fromNodeHeaders(req.headers),
						asResponse: true,
					}),
			);

			for (const cookie of baRes.headers.getSetCookie()) {
				res.append("Set-Cookie", cookie);
			}

			if (!baRes.ok) {
				let detail = "registration failed";
				try {
					const errJson = (await baRes.json()) as {
						message?: string;
						detail?: string;
					};
					detail = errJson.message || errJson.detail || detail;
				} catch {
					// ignore
				}
				res.status(baRes.status).json({ detail });
				return;
			}

			const createdUser = present(
				state.db.get<UserRow>("SELECT * FROM users WHERE username = $u", {
					$u: username,
				}),
			);
			const setCookies = baRes.headers.getSetCookie();
			const sessionCookiePair = setCookies
				.map((c) => c.split(";")[0] ?? "")
				.find((c) => c.startsWith(`${COOKIE_NAME}=`));
			const rawCookieVal = sessionCookiePair
				? sessionCookiePair.slice(`${COOKIE_NAME}=`.length)
				: undefined;
			const resolvedSession = state.sessionManager.resolve(
				state.db,
				rawCookieVal,
			);

			res.clearCookie(INVITE_COOKIE_NAME, { path: "/" });
			if (resolvedSession) {
				res.setHeader("X-CSRF-Token", resolvedSession.csrf_token);
			}
			res.json({
				status: "registered",
				csrf_token: resolvedSession?.csrf_token ?? null,
				user: {
					id: createdUser.id,
					username: createdUser.username,
					email: publicUserEmail(createdUser),
					role: createdUser.role,
				},
			});
		}),
	);

	return router;
}

/** Master-only invite code management (`/api/admin/invites`). */
export function adminInvitesRouter(state: AppState): Router {
	const router = Router();
	const { db } = state;

	router.get("/", requireMaster(state), (_req, res) => {
		const rows = db.all<InviteCodeRow>(
			"SELECT * FROM invite_codes ORDER BY created_at DESC",
		);
		res.json({
			invites: rows.map((r) => serializeInvite(state, r)),
		});
	});

	router.post(
		"/",
		requireSession(state),
		requireCsrf,
		requireMaster(state),
		(req, res) => {
			const master = present(req.currentUser);
			const body = req.body ?? {};
			const role = body.role === "master" ? "master" : "user";
			if (
				body.role !== undefined &&
				body.role !== "user" &&
				body.role !== "master"
			) {
				res.status(400).json({ detail: "role must be 'user' or 'master'" });
				return;
			}
			const maxUses =
				body.max_uses === null
					? null
					: body.max_uses !== undefined
						? Number(body.max_uses)
						: 1;
			if (maxUses !== null && (!Number.isFinite(maxUses) || maxUses < 1)) {
				res
					.status(400)
					.json({ detail: "max_uses must be a positive integer or null" });
				return;
			}
			let expiresAt: string | null = null;
			if (typeof body.expires_at === "string" && body.expires_at.trim()) {
				const parsed = new Date(body.expires_at);
				if (Number.isNaN(parsed.getTime())) {
					res.status(400).json({ detail: "invalid expires_at timestamp" });
					return;
				}
				expiresAt = parsed.toISOString();
			}
			const quotaBytes =
				body.quota_bytes !== undefined && body.quota_bytes !== null
					? Number(body.quota_bytes)
					: null;

			const { code, row } = createInviteCode(state, {
				createdById: master.id,
				label: typeof body.label === "string" ? body.label : null,
				role,
				canUpload: body.can_upload !== undefined ? !!body.can_upload : true,
				quotaBytes,
				maxUses,
				expiresAt,
			});

			recordAudit(db, {
				actor: master.username,
				action: "invite.created",
				target: `invite:${row.id}`,
				ip: clientIp(state, req),
			});
			res.json({
				...serializeInvite(state, row),
				code,
			});
		},
	);

	router.delete(
		"/:id",
		requireSession(state),
		requireCsrf,
		requireMaster(state),
		(req, res) => {
			const master = present(req.currentUser);
			const id = Number(req.params.id);
			const row = db.get<InviteCodeRow>(
				"SELECT * FROM invite_codes WHERE id = $id",
				{ $id: id },
			);
			if (!row) {
				res.status(404).json({ detail: "invite not found" });
				return;
			}
			db.run("DELETE FROM invite_codes WHERE id = $id", { $id: id });
			recordAudit(db, {
				actor: master.username,
				action: "invite.deleted",
				target: `invite:${id}`,
				ip: clientIp(state, req),
			});
			res.json({ status: "deleted" });
		},
	);

	return router;
}

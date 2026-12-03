import express, { Router } from "express";
import type { AppState } from "../appState.ts";
import { recordAudit } from "../audit.ts";
import type { UserRow } from "../db/rows.ts";
import { asyncHandler } from "../middleware/asyncHandler.ts";
import { requireSession } from "../middleware/auth.ts";
import { present } from "../present.ts";
import {
	createBetterAuthExpressHandler,
	isDiscordEnabled,
} from "../security/betterAuth.ts";
import { requireCsrf } from "../security/csrf.ts";
import { verifyPassword } from "../security/passwords.ts";
import { COOKIE_NAME } from "../security/sessions.ts";

interface AuthSessionListRow {
	id: number;
	user_id: number;
	token: string;
	ip_address: string | null;
	user_agent: string | null;
	country_code: string | null;
	created_at: string;
	updated_at: string;
	last_seen_at: string | null;
	expires_at: string;
}

export function userHasPassword(state: AppState, userId: number): boolean {
	const cred = state.db.get<{ password: string | null }>(
		"SELECT password FROM auth_accounts WHERE user_id = $id AND provider_id = 'credential'",
		{ $id: userId },
	);
	if (cred?.password) return true;
	const user = state.db.get<{ password_hash: string }>(
		"SELECT password_hash FROM users WHERE id = $id",
		{ $id: userId },
	);
	return Boolean(user?.password_hash);
}

export async function verifyUserPassword(
	state: AppState,
	userId: number,
	candidate: string,
): Promise<boolean> {
	const cred = state.db.get<{ password: string | null }>(
		"SELECT password FROM auth_accounts WHERE user_id = $id AND provider_id = 'credential'",
		{ $id: userId },
	);
	if (cred?.password) {
		return verifyPassword(candidate, cred.password);
	}
	const user = state.db.get<{ password_hash: string }>(
		"SELECT password_hash FROM users WHERE id = $id",
		{ $id: userId },
	);
	if (user?.password_hash) {
		return verifyPassword(candidate, user.password_hash);
	}
	return false;
}

/**
 * Mounted at `/api/auth` BEFORE the global `express.json()` middleware so
 * Better Auth's `toNodeHandler` receives raw request body streams on all
 * `/api/auth/*` endpoints (`/sign-in/*`, `/sign-up/*`, `/two-factor/*`,
 * `/passkey/*`, `/callback/discord`, `/link-social`, `/get-session`, etc.).
 *
 * Our small companion endpoints (`/config`, `/logout`, `/sessions*`) attach
 * local `express.json()` only where needed.
 */
export function authRouter(state: AppState): Router {
	const router = Router();
	const { db, sessionManager } = state;
	const jsonParser = express.json({ limit: "64kb" });

	router.get("/config", (_req, res) => {
		res.json({
			discord_enabled: isDiscordEnabled(state),
		});
	});

	router.post("/logout", requireSession(state), requireCsrf, (req, res) => {
		const cookieValue = req.cookies?.[COOKIE_NAME] as string | undefined;
		sessionManager.destroy(db, cookieValue);
		const user = db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
			$id: present(req.sessionRow).user_id,
		});
		recordAudit(db, {
			actor: user?.username ?? String(present(req.sessionRow).user_id),
			action: "logout",
		});
		res.clearCookie(COOKIE_NAME, { path: "/" });
		res.json({ status: "logged_out" });
	});

	router.get("/sessions", requireSession(state), (req, res) => {
		const current = present(req.sessionRow);
		const rows = db.all<AuthSessionListRow>(
			"SELECT * FROM auth_sessions WHERE user_id = $userId AND expires_at > $now ORDER BY created_at DESC",
			{ $userId: current.user_id, $now: new Date().toISOString() },
		);
		res.json({
			sessions: rows.map((s) => ({
				id: s.token,
				ip_address: s.ip_address,
				user_agent: s.user_agent,
				country_code: s.country_code,
				created_at: s.created_at,
				last_seen_at: s.last_seen_at || s.updated_at || s.created_at,
				expires_at: s.expires_at,
				is_current: s.token === current.token,
			})),
		});
	});

	router.delete(
		"/sessions/:id",
		jsonParser,
		requireSession(state),
		requireCsrf,
		asyncHandler(async (req, res) => {
			const { current_password: currentPassword } = req.body ?? {};
			const current = present(req.sessionRow);
			const user = present(
				db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
					$id: current.user_id,
				}),
			);
			if (userHasPassword(state, user.id)) {
				if (
					typeof currentPassword !== "string" ||
					!(await verifyUserPassword(state, user.id, currentPassword))
				) {
					res.status(401).json({ detail: "invalid credentials" });
					return;
				}
			}
			const target = db.get<AuthSessionListRow>(
				"SELECT * FROM auth_sessions WHERE token = $token",
				{ $token: String(req.params.id) },
			);
			if (!target || target.user_id !== current.user_id) {
				res.status(404).json({ detail: "session not found" });
				return;
			}
			db.run("DELETE FROM auth_sessions WHERE id = $id", { $id: target.id });
			recordAudit(db, {
				actor: user.username,
				action: "session.revoked",
				target: target.token,
			});
			res.json({ status: "revoked" });
		}),
	);

	router.delete(
		"/sessions",
		jsonParser,
		requireSession(state),
		requireCsrf,
		asyncHandler(async (req, res) => {
			const { current_password: currentPassword } = req.body ?? {};
			const current = present(req.sessionRow);
			const user = present(
				db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
					$id: current.user_id,
				}),
			);
			if (userHasPassword(state, user.id)) {
				if (
					typeof currentPassword !== "string" ||
					!(await verifyUserPassword(state, user.id, currentPassword))
				) {
					res.status(401).json({ detail: "invalid credentials" });
					return;
				}
			}
			db.run("DELETE FROM auth_sessions WHERE user_id = $userId", {
				$userId: current.user_id,
			});
			recordAudit(db, { actor: user.username, action: "session.revoked_all" });
			res.clearCookie(COOKIE_NAME, { path: "/" });
			res.json({ status: "all_revoked" });
		}),
	);

	// Delegate every Better Auth route (/sign-in/*, /sign-up/*, /get-session,
	// /sign-out, /two-factor/*, /passkey/*, /callback/discord, /link-social, etc.)
	router.use(createBetterAuthExpressHandler(state));

	return router;
}

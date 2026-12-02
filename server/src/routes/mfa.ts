import { Router } from "express";
import type { AppState } from "../appState.ts";
import { recordAudit } from "../audit.ts";
import { nowIso, type UserRow } from "../db/rows.ts";
import { asyncHandler } from "../middleware/asyncHandler.ts";
import { clientIp, requireSession } from "../middleware/auth.ts";
import { present } from "../present.ts";
import {
	isDiscordEnabled,
	PASSKEY_REAUTH_PREFIX,
	PASSKEY_REAUTH_TTL_MS,
} from "../security/betterAuth.ts";
import { requireCsrf } from "../security/csrf.ts";
import { userHasPassword, verifyUserPassword } from "./auth.ts";

interface PasskeyRow {
	id: number;
	name: string | null;
	created_at: string | null;
}

interface TwoFactorRow {
	id: number;
	verified: number | null;
}

interface ConnectedAccountRow {
	id: number;
	provider_id: string;
	account_id: string;
	created_at: string;
}

/**
 * MFA & connected OAuth overview + password-reauthenticated factor removal,
 * mounted at `/api/account/mfa`.
 *
 * Factor enrollment and login verification run through Better Auth's `twoFactor`
 * (`/api/auth/two-factor/*`) and `passkey` (`/api/auth/passkey/*`) plugins.
 */
export function mfaRouter(state: AppState): Router {
	const router = Router();
	const { db } = state;

	router.get("/", requireSession(state), (req, res) => {
		const userId = present(req.sessionRow).user_id;
		const user = db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
			$id: userId,
		});
		const totpRows = db.all<TwoFactorRow>(
			"SELECT id, verified FROM auth_two_factor WHERE user_id = $id AND verified = 1",
			{ $id: userId },
		);
		const passkeyRows = db.all<PasskeyRow>(
			"SELECT id, name, created_at FROM auth_passkeys WHERE user_id = $id ORDER BY id ASC",
			{ $id: userId },
		);
		const connected = db.all<ConnectedAccountRow>(
			"SELECT id, provider_id, account_id, created_at FROM auth_accounts WHERE user_id = $id AND provider_id != 'credential' ORDER BY created_at ASC",
			{ $id: userId },
		);

		const credentials = [
			...totpRows.map((t) => ({
				id: `totp:${t.id}`,
				kind: "totp" as const,
				label: "Authenticator app",
				created_at: user?.updated_at || user?.created_at || nowIso(),
				updated_at: null,
			})),
			...passkeyRows.map((p) => ({
				id: `passkey:${p.id}`,
				raw_id: String(p.id),
				kind: "webauthn" as const,
				label: p.name ?? "Passkey",
				created_at: p.created_at ?? user?.created_at ?? nowIso(),
				updated_at: null,
			})),
		];

		res.json({
			credentials,
			has_password: userHasPassword(state, userId),
			discord_enabled: isDiscordEnabled(state),
			connected_accounts: connected.map((c) => ({
				id: String(c.id),
				provider_id: c.provider_id,
				account_id: c.account_id,
				created_at: c.created_at,
			})),
		});
	});

	/** Re-authentication check before enrolling a passkey on a password-bearing
	 * account, so a stolen session cookie cannot silently register a persistent
	 * passkey without proving the current password. */
	router.post(
		"/reauth",
		requireSession(state),
		requireCsrf,
		asyncHandler(async (req, res) => {
			const sessionRow = present(req.sessionRow);
			const userId = sessionRow.user_id;
			const user = present(
				db.get<UserRow>("SELECT * FROM users WHERE id = $id", { $id: userId }),
			);
			const ip = clientIp(state, req);
			if (!state.lockout.checkLoginAllowed(db, user.username, ip)) {
				res.status(429).json({ detail: "too many attempts, try again later" });
				return;
			}
			if (userHasPassword(state, userId)) {
				const { current_password: currentPassword } = req.body ?? {};
				if (
					typeof currentPassword !== "string" ||
					!(await verifyUserPassword(state, userId, currentPassword))
				) {
					state.lockout.recordFailure(db, user.username, "username");
					res.status(401).json({ detail: "invalid credentials" });
					return;
				}
			}
			const identifier = `${PASSKEY_REAUTH_PREFIX}${sessionRow.token}`;
			const now = nowIso();
			const expiresAt = new Date(
				Date.now() + PASSKEY_REAUTH_TTL_MS,
			).toISOString();
			db.transaction(() => {
				db.run("DELETE FROM auth_verifications WHERE identifier = $id", {
					$id: identifier,
				});
				db.run(
					`INSERT INTO auth_verifications (identifier, value, expires_at, created_at, updated_at)
           VALUES ($id, $val, $exp, $now, $now)`,
					{
						$id: identifier,
						$val: String(userId),
						$exp: expiresAt,
						$now: now,
					},
				);
			});
			res.json({ status: "ok" });
		}),
	);

	router.delete(
		"/:id",
		requireSession(state),
		requireCsrf,
		asyncHandler(async (req, res) => {
			const { current_password: currentPassword } = req.body ?? {};
			const sessionRow = present(req.sessionRow);
			const user = present(
				db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
					$id: sessionRow.user_id,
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

			const rawParam = String(req.params.id);
			if (rawParam.startsWith("totp:")) {
				const totpId = Number(rawParam.slice("totp:".length));
				const existing = db.get<{ id: number }>(
					"SELECT id FROM auth_two_factor WHERE id = $id AND user_id = $uid",
					{ $id: totpId, $uid: user.id },
				);
				if (!existing) {
					res.status(404).json({ detail: "credential not found" });
					return;
				}
				db.transaction(() => {
					db.run("DELETE FROM auth_two_factor WHERE user_id = $uid", {
						$uid: user.id,
					});
					db.run(
						"UPDATE users SET two_factor_enabled = 0, updated_at = $now WHERE id = $uid",
						{ $now: nowIso(), $uid: user.id },
					);
				});
			} else {
				const pkId = rawParam.startsWith("passkey:")
					? Number(rawParam.slice("passkey:".length))
					: Number(rawParam);
				const existing = db.get<{ id: number }>(
					"SELECT id FROM auth_passkeys WHERE id = $id AND user_id = $uid",
					{ $id: pkId, $uid: user.id },
				);
				if (!existing) {
					res.status(404).json({ detail: "credential not found" });
					return;
				}
				db.run("DELETE FROM auth_passkeys WHERE id = $id AND user_id = $uid", {
					$id: pkId,
					$uid: user.id,
				});
			}

			recordAudit(db, {
				actor: user.username,
				action: "mfa.credential_removed",
				target: `credential:${rawParam}`,
				ip: clientIp(state, req),
			});
			res.json({ status: "removed" });
		}),
	);

	return router;
}

/**
 * One-shot migration of pre-Better-Auth TOTP enrolments.
 *
 * The old `routes/mfa.ts` stored each authenticator as a `credentials` row with
 * `kind = 'totp'` and `secret_blob = sealSecret(MASTER_KEY, <otplib base32
 * seed>)`. Better Auth's `twoFactor` plugin reads `auth_two_factor.secret`,
 * encrypted with its own secret, and natively accepts *imported* seeds stored
 * as `base32:<seed>` -- the HMAC key is then the base32-decoded bytes, exactly
 * what otplib used. So an existing authenticator keeps producing valid codes
 * with no re-enrolment.
 *
 * Better Auth holds one TOTP secret per user: the oldest legacy credential is
 * carried forward and any extra ones are dropped (and logged). Backup codes did
 * not exist before, so migrated users start with none and can generate a set
 * from Settings -> Security.
 *
 * Async (Better Auth's symmetric encryption is WebCrypto), so it runs from
 * `index.ts` once the app state exists rather than inside `createSqliteDb`.
 * Idempotent: a user that already has an `auth_two_factor` row is skipped, and
 * migrated legacy rows are deleted.
 */
import { symmetricEncrypt } from "better-auth/crypto";
import type { AppState } from "../appState.ts";
import { recordAudit } from "../audit.ts";
import { getMasterKey } from "../config.ts";
import { openSecret } from "../crypto/secretEncrypt.ts";
import { getLogger } from "../logging.ts";

const log = getLogger("app.legacy_totp");

const BASE32_RE = /^[A-Z2-7]+=*$/;

interface LegacyTotpRow {
	id: number;
	user_id: number;
	secret_blob: Uint8Array;
	totp_last_step: number | null;
	username: string;
}

export interface LegacyTotpResult {
	migrated: number;
	skipped: number;
}

export async function migrateLegacyTotp(
	state: AppState,
): Promise<LegacyTotpResult> {
	const { db } = state;
	const rows = db.all<LegacyTotpRow>(
		`SELECT c.id, c.user_id, c.secret_blob, c.totp_last_step, u.username
       FROM credentials c
       JOIN users u ON u.id = c.user_id
      WHERE c.kind = 'totp' AND c.secret_blob IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM auth_two_factor t WHERE t.user_id = c.user_id)
      ORDER BY c.user_id, c.created_at ASC, c.id ASC`,
	);
	const result: LegacyTotpResult = { migrated: 0, skipped: 0 };
	if (rows.length === 0) return result;

	const ctx = await state.betterAuth.$context;
	const masterKey = getMasterKey(state.settings);
	const seen = new Set<number>();

	for (const row of rows) {
		if (seen.has(row.user_id)) continue;
		let seed: string;
		try {
			seed = openSecret(masterKey, Buffer.from(row.secret_blob))
				.toString("utf8")
				.trim()
				.toUpperCase();
		} catch (err) {
			result.skipped++;
			log.warning(
				`legacy TOTP credential ${row.id} for user_id=${row.user_id} could not be unsealed (wrong MASTER_KEY_B64?), left in place: ${err instanceof Error ? err.message : String(err)}`,
			);
			continue;
		}
		if (!BASE32_RE.test(seed)) {
			result.skipped++;
			log.warning(
				`legacy TOTP credential ${row.id} for user_id=${row.user_id} is not a base32 seed, left in place`,
			);
			continue;
		}
		seen.add(row.user_id);

		const secret = await symmetricEncrypt({
			key: ctx.secretConfig,
			data: `base32:${seed}`,
		});
		const backupCodes = await symmetricEncrypt({
			key: ctx.secretConfig,
			data: "[]",
		});

		const dropped = db.transaction(() => {
			db.run(
				`INSERT INTO auth_two_factor (secret, backup_codes, user_id, verified, totp_last_step)
         VALUES ($secret, $backup, $userId, 1, $lastStep)`,
				{
					$secret: secret,
					$backup: backupCodes,
					$userId: row.user_id,
					$lastStep: row.totp_last_step,
				},
			);
			db.run("UPDATE users SET two_factor_enabled = 1 WHERE id = $id", {
				$id: row.user_id,
			});
			const extra =
				db.get<{ n: number }>(
					"SELECT COUNT(*) AS n FROM credentials WHERE user_id = $id AND kind = 'totp'",
					{ $id: row.user_id },
				)?.n ?? 1;
			db.run("DELETE FROM credentials WHERE user_id = $id AND kind = 'totp'", {
				$id: row.user_id,
			});
			return extra - 1;
		});

		recordAudit(db, {
			actor: "system",
			action: "mfa.legacy_totp_migrated",
			target: `user:${row.username}`,
		});
		if (dropped > 0) {
			log.warning(
				`user_id=${row.user_id} had ${dropped + 1} legacy authenticators; kept the oldest, dropped ${dropped}`,
			);
		}
		result.migrated++;
	}

	if (result.migrated > 0) {
		log.info(
			`migrated ${result.migrated} legacy TOTP enrolment(s) to Better Auth`,
		);
	}
	return result;
}

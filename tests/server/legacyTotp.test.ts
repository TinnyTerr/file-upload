/**
 * Pre-Better-Auth authenticator apps were stored as sealed otplib seeds in
 * `credentials`. After the migration they must keep producing valid codes --
 * a user who enrolled before the upgrade signs in with the same app.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { authenticator } from "otplib";
import { getMasterKey } from "../../server/src/config.ts";
import { sealSecret } from "../../server/src/crypto/secretEncrypt.ts";
import { nowIso, type UserRow } from "../../server/src/db/rows.ts";
import { present } from "../../server/src/present.ts";
import { migrateLegacyTotp } from "../../server/src/security/legacyTotp.ts";
import { twoFactorChallenge, verifyTotp } from "./authHelpers.ts";
import { type Harness, makeHarness, makeUser } from "./harness.ts";

function insertLegacyTotp(
	h: Harness,
	user: UserRow,
	blob: Buffer,
	createdAt = nowIso(),
): void {
	h.db.run(
		`INSERT INTO credentials (user_id, kind, secret_blob, label, created_at)
     VALUES ($u, 'totp', $blob, 'Authenticator app', $at)`,
		{ $u: user.id, $blob: blob, $at: createdAt },
	);
}

function legacySeal(h: Harness, seed: string): Buffer {
	return sealSecret(getMasterKey(h.state.settings), Buffer.from(seed));
}

describe("legacy TOTP migration", () => {
	let h: Harness;
	afterEach(() => h.close());

	test("a pre-upgrade authenticator still completes sign-in", async () => {
		h = await makeHarness();
		const user = await makeUser(h.db, "oldtimer");
		const seed = authenticator.generateSecret();
		insertLegacyTotp(h, user, legacySeal(h, seed));

		const result = await migrateLegacyTotp(h.state);
		expect(result).toEqual({ migrated: 1, skipped: 0 });

		const migrated = present(
			h.db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
				$id: user.id,
			}),
		);
		expect(migrated.two_factor_enabled).toBe(1);
		expect(
			h.db.get<{ n: number }>(
				"SELECT COUNT(*) AS n FROM credentials WHERE user_id = $id AND kind = 'totp'",
				{ $id: user.id },
			)?.n,
		).toBe(0);

		// Password now leads to the second factor, and the *old* seed passes it.
		const challenge = await twoFactorChallenge(h, "oldtimer");
		const res = await verifyTotp(h, challenge, authenticator.generate(seed));
		expect(res.status).toBe(200);
		expect(res.headers.get("set-cookie")).toContain("fu_session=");

		const audit = h.db.get<{ n: number }>(
			"SELECT COUNT(*) AS n FROM audit_log WHERE action = 'mfa.legacy_totp_migrated'",
		);
		expect(audit?.n).toBe(1);
	});

	test("is idempotent and keeps only the oldest of several authenticators", async () => {
		h = await makeHarness();
		const user = await makeUser(h.db, "twoapps");
		const oldSeed = authenticator.generateSecret();
		const newSeed = authenticator.generateSecret();
		insertLegacyTotp(h, user, legacySeal(h, oldSeed), "2020-01-01T00:00:00Z");
		insertLegacyTotp(h, user, legacySeal(h, newSeed), "2024-01-01T00:00:00Z");

		expect((await migrateLegacyTotp(h.state)).migrated).toBe(1);
		expect((await migrateLegacyTotp(h.state)).migrated).toBe(0);
		expect(
			h.db.get<{ n: number }>(
				"SELECT COUNT(*) AS n FROM auth_two_factor WHERE user_id = $id",
				{ $id: user.id },
			)?.n,
		).toBe(1);

		const challenge = await twoFactorChallenge(h, "twoapps");
		expect(
			(await verifyTotp(h, challenge, authenticator.generate(oldSeed))).status,
		).toBe(200);
	});

	test("an unreadable blob is skipped and left for the operator", async () => {
		h = await makeHarness();
		const user = await makeUser(h.db, "corrupt");
		insertLegacyTotp(h, user, Buffer.from("definitely not sealed"));

		expect(await migrateLegacyTotp(h.state)).toEqual({
			migrated: 0,
			skipped: 1,
		});
		expect(
			h.db.get<{ n: number }>(
				"SELECT COUNT(*) AS n FROM credentials WHERE user_id = $id",
				{ $id: user.id },
			)?.n,
		).toBe(1);
		const row = present(
			h.db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
				$id: user.id,
			}),
		);
		expect(row.two_factor_enabled).toBe(0);
	});

	test("users already on Better Auth TOTP are left alone", async () => {
		h = await makeHarness();
		const user = await makeUser(h.db, "already");
		h.db.run(
			"INSERT INTO auth_two_factor (secret, backup_codes, user_id, verified) VALUES ('x', 'y', $u, 1)",
			{ $u: user.id },
		);
		insertLegacyTotp(h, user, legacySeal(h, authenticator.generateSecret()));
		expect((await migrateLegacyTotp(h.state)).migrated).toBe(0);
		expect(
			h.db.get<{ secret: string }>(
				"SELECT secret FROM auth_two_factor WHERE user_id = $u",
				{ $u: user.id },
			)?.secret,
		).toBe("x");
	});
});

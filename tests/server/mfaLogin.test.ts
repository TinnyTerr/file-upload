/**
 * The second factor has to survive a leaked password. That means the TOTP
 * step is throttled on the same counters as the password step, the counter is
 * only cleared once a session is actually issued, and an accepted code cannot
 * be presented twice.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { authenticator } from "otplib";
import type { UserRow } from "../../server/src/db/rows.ts";
import { present } from "../../server/src/present.ts";
import { type Harness, makeHarness, makeUser } from "./harness.ts";

const PASSWORD = "correct horse battery staple";

function extractCookiePair(res: Response, prefix: string): string {
	for (const raw of res.headers.getSetCookie()) {
		const pair = present(raw.split(";")[0]).trim();
		if (pair.startsWith(`${prefix}=`)) return pair;
	}
	throw new Error(`missing Set-Cookie for ${prefix}`);
}

async function enrolledMaster(
	h: Harness,
	username: string,
): Promise<{ user: UserRow; secret: string }> {
	const user = await makeUser(h.db, username, "master");
	const { cookie } = h.signIn(user);

	const enableRes = await h.request("/api/auth/two-factor/enable", {
		method: "POST",
		cookie,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ password: PASSWORD, method: "totp" }),
	});
	expect(enableRes.status).toBe(200);
	const { totpURI } = (await enableRes.json()) as { totpURI: string };
	const secret = present(new URL(totpURI).searchParams.get("secret"));

	const confirmRes = await h.request("/api/auth/two-factor/verify-totp", {
		method: "POST",
		cookie,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ code: authenticator.generate(secret) }),
	});
	expect(confirmRes.status).toBe(200);

	// Clear the setup confirmation replay stamp so login tests running in the
	// same 30 s TOTP window can present a fresh first login code.
	h.db.run(
		"UPDATE auth_two_factor SET totp_last_step = NULL, totp_last_code = NULL WHERE user_id = $id",
		{ $id: user.id },
	);
	h.db.run("DELETE FROM auth_sessions WHERE user_id = $id", { $id: user.id });

	return { user, secret };
}

async function login(h: Harness, username: string): Promise<Response> {
	return h.request("/api/auth/sign-in/username", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ username, password: PASSWORD }),
	});
}

async function challengeCookieFor(
	h: Harness,
	username: string,
): Promise<string> {
	const res = await login(h, username);
	expect(res.status).toBe(200);
	const body = (await res.json()) as { twoFactorRedirect?: boolean };
	expect(body.twoFactorRedirect).toBe(true);
	return extractCookiePair(res, "better-auth.two_factor");
}

async function verify(
	h: Harness,
	twoFactorCookie: string,
	code: string,
): Promise<Response> {
	return h.request("/api/auth/two-factor/verify-totp", {
		method: "POST",
		cookie: twoFactorCookie,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ code }),
	});
}

describe("TOTP login step", () => {
	let h: Harness;
	afterEach(() => h.close());

	test("wrong codes lock the account like wrong passwords do", async () => {
		h = await makeHarness();
		await enrolledMaster(h, "guessed");
		const twoFactorCookie = await challengeCookieFor(h, "guessed");
		for (let i = 0; i < 5; i++) {
			expect((await verify(h, twoFactorCookie, "000000")).status).toBe(401);
		}
		// Five failures is the lock. Re-authenticating with the (correct)
		// password does not hand out a fresh challenge: the account is locked
		// until the window passes, exactly as after five wrong passwords.
		expect((await login(h, "guessed")).status).toBe(429);
	});

	test("an accepted code is refused when presented again", async () => {
		h = await makeHarness();
		const { secret } = await enrolledMaster(h, "replayed");
		const code = authenticator.generate(secret);

		const first = await verify(
			h,
			await challengeCookieFor(h, "replayed"),
			code,
		);
		expect(first.status).toBe(200);
		expect(first.headers.get("set-cookie")).toContain("fu_session=");

		const again = await verify(
			h,
			await challengeCookieFor(h, "replayed"),
			code,
		);
		expect(again.status).toBe(401);
	});
});

describe("MFA enrolment re-authentication", () => {
	let h: Harness;
	afterEach(() => h.close());

	test("starting an enrolment needs the current password", async () => {
		h = await makeHarness();
		const user = await makeUser(h.db, "enroller");
		const { cookie } = h.signIn(user);

		const enableTotp = (body: unknown) =>
			h.request("/api/auth/two-factor/enable", {
				method: "POST",
				cookie,
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		expect((await enableTotp({ method: "totp" })).status).toBe(400);
		expect(
			(await enableTotp({ password: "nope", method: "totp" })).status,
		).toBe(400);

		const ok = await enableTotp({ password: PASSWORD, method: "totp" });
		expect(ok.status).toBe(200);
		const { totpURI } = (await ok.json()) as { totpURI: string };
		const secret = present(new URL(totpURI).searchParams.get("secret"));
		expect(secret).toBeString();

		const rogueSecret = authenticator.generateSecret();
		const rogueConfirm = await h.request("/api/auth/two-factor/verify-totp", {
			method: "POST",
			cookie,
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				code: authenticator.generate(rogueSecret),
			}),
		});
		expect(rogueConfirm.status).toBe(401);

		const validConfirm = await h.request("/api/auth/two-factor/verify-totp", {
			method: "POST",
			cookie,
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				code: authenticator.generate(secret),
			}),
		});
		expect(validConfirm.status).toBe(200);

		// Better Auth rotates the session cookie when enabling 2FA; pick up the
		// rotated cookie and its matching CSRF token.
		const rotatedCookie = extractCookiePair(validConfirm, "fu_session");
		const mfaCheck = await h.request("/api/account/mfa", {
			cookie: rotatedCookie,
		});
		expect(mfaCheck.status).toBe(200);
		const rotatedCsrf = present(mfaCheck.headers.get("x-csrf-token"));

		// Passkey registration options also require password re-authentication first.
		const unauthedPasskeyOpts = await h.request(
			"/api/auth/passkey/generate-register-options",
			{ cookie: rotatedCookie },
		);
		expect(unauthedPasskeyOpts.status).toBe(401);

		const wrongReauth = await h.request("/api/account/mfa/reauth", {
			method: "POST",
			cookie: rotatedCookie,
			csrf: rotatedCsrf,
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ current_password: "wrong" }),
		});
		expect(wrongReauth.status).toBe(401);

		const okReauth = await h.request("/api/account/mfa/reauth", {
			method: "POST",
			cookie: rotatedCookie,
			csrf: rotatedCsrf,
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ current_password: PASSWORD }),
		});
		expect(okReauth.status).toBe(200);

		const authedPasskeyOpts = await h.request(
			"/api/auth/passkey/generate-register-options",
			{ cookie: rotatedCookie },
		);
		expect(authedPasskeyOpts.status).toBe(200);
	});
});

describe("Better Auth admin role mapping", () => {
	let h: Harness;
	afterEach(() => h.close());

	test("master accounts hold Better Auth admin permissions while regular users do not", async () => {
		h = await makeHarness();
		const master = await makeUser(h.db, "chief", "master");
		const regular = await makeUser(h.db, "member", "user");

		const masterSession = h.signIn(master);
		const regularSession = h.signIn(regular);

		const denied = await h.request("/api/auth/admin/list-users", {
			cookie: regularSession.cookie,
		});
		expect(denied.status).toBe(403);

		const allowed = await h.request("/api/auth/admin/list-users", {
			cookie: masterSession.cookie,
		});
		expect(allowed.status).toBe(200);
		const body = (await allowed.json()) as {
			users: Array<{ username: string; role: string }>;
			total: number;
		};
		expect(body.total).toBe(2);
	});
});

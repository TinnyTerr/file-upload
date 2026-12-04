/** Shared helpers for tests that drive the real Better Auth ceremonies. */
import { expect } from "bun:test";
import { present } from "../../server/src/present.ts";
import type { Harness } from "./harness.ts";

/** Password `makeUser` gives every account. */
export const PASSWORD = "correct horse battery staple";

export function extractCookiePair(res: Response, prefix: string): string {
	for (const raw of res.headers.getSetCookie()) {
		const pair = present(raw.split(";")[0]).trim();
		if (pair.startsWith(`${prefix}=`)) return pair;
	}
	throw new Error(`missing Set-Cookie for ${prefix}`);
}

export function maybeCookiePair(
	res: Response,
	prefix: string,
): string | undefined {
	for (const raw of res.headers.getSetCookie()) {
		const pair = present(raw.split(";")[0]).trim();
		if (pair.startsWith(`${prefix}=`)) return pair;
	}
	return undefined;
}

export function postJson(
	h: Harness,
	path: string,
	body: unknown,
	init: { cookie?: string; csrf?: string; method?: string } = {},
): Promise<Response> {
	return h.request(path, {
		method: init.method ?? "POST",
		cookie: init.cookie,
		csrf: init.csrf,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

export function passwordLogin(
	h: Harness,
	username: string,
	password = PASSWORD,
): Promise<Response> {
	return postJson(h, "/api/auth/sign-in/username", { username, password });
}

/** Signs in with a password and returns the pending 2FA challenge cookie. */
export async function twoFactorChallenge(
	h: Harness,
	username: string,
): Promise<string> {
	const res = await passwordLogin(h, username);
	expect(res.status).toBe(200);
	const body = (await res.json()) as { twoFactorRedirect?: boolean };
	expect(body.twoFactorRedirect).toBe(true);
	return extractCookiePair(res, "better-auth.two_factor");
}

export function verifyTotp(
	h: Harness,
	twoFactorCookie: string,
	code: string,
	extra: Record<string, unknown> = {},
): Promise<Response> {
	return postJson(
		h,
		"/api/auth/two-factor/verify-totp",
		{ code, ...extra },
		{ cookie: twoFactorCookie },
	);
}

/** Reads the `X-CSRF-Token` a session-authenticated GET hands back. */
export async function csrfFor(h: Harness, cookie: string): Promise<string> {
	const res = await h.request("/api/account/me", { cookie });
	expect(res.status).toBe(200);
	return present(res.headers.get("x-csrf-token"));
}

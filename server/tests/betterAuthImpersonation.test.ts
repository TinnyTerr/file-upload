import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PASSWORD, postJson } from "./authHelpers.ts";
import { type Harness, makeHarness, makeUser } from "./harness.ts";

describe("Better Auth admin impersonation & ban", () => {
	let h: Harness;
	let masterCookie = "";
	let masterCsrf = "";
	let regularCookie = "";
	let regularCsrf = "";
	let regularUserId = 0;

	beforeAll(async () => {
		h = await makeHarness();
		const master = await makeUser(h.state.db, "master_imp", "master");
		const masterSession = h.signIn(master);
		masterCookie = masterSession.cookie;
		masterCsrf = masterSession.csrf;

		const regular = await makeUser(h.state.db, "regular_imp", "user");
		regularUserId = regular.id;
		const regularSession = h.signIn(regular);
		regularCookie = regularSession.cookie;
		regularCsrf = regularSession.csrf;
	});

	afterAll(async () => {
		await h.close();
	});

	test("regular user cannot impersonate", async () => {
		const res = await postJson(
			h,
			"/api/auth/admin/impersonate-user",
			{ userId: String(regularUserId) },
			{ cookie: regularCookie, csrf: regularCsrf },
		);
		expect(res.status).toBe(403);
	});

	test("master can impersonate a user", async () => {
		const impRes = await postJson(
			h,
			"/api/auth/admin/impersonate-user",
			{ userId: String(regularUserId) },
			{ cookie: masterCookie, csrf: masterCsrf },
		);
		expect(impRes.status).toBe(200);
		const impBody = (await impRes.json()) as {
			session: { impersonatedBy?: string | null };
			user: { id: string; username: string };
		};
		expect(impBody.session.impersonatedBy).toBeTruthy();
		expect(impBody.user.username).toBe("regular_imp");
	});

	test("master can ban and unban a user", async () => {
		const banRes = await postJson(
			h,
			"/api/auth/admin/ban-user",
			{
				userId: String(regularUserId),
				banReason: "test ban",
			},
			{ cookie: masterCookie, csrf: masterCsrf },
		);
		expect(banRes.status).toBe(200);

		const unbanRes = await postJson(
			h,
			"/api/auth/admin/unban-user",
			{ userId: String(regularUserId) },
			{ cookie: masterCookie, csrf: masterCsrf },
		);
		expect(unbanRes.status).toBe(200);
	});
});

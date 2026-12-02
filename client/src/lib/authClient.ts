import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/client";
import {
	adminClient,
	twoFactorClient,
	usernameClient,
} from "better-auth/client/plugins";
import { adminAc, userAc } from "better-auth/plugins/admin/access";

export const authClient = createAuthClient({
	basePath: "/api/auth",
	plugins: [
		usernameClient(),
		twoFactorClient(),
		passkeyClient(),
		adminClient({
			roles: {
				master: adminAc,
				admin: adminAc,
				user: userAc,
			},
		}),
	],
});

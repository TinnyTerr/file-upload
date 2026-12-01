import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { passkey } from "@better-auth/passkey";
import { APIError, betterAuth } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import { twoFactor, username } from "better-auth/plugins";
import type { Request, RequestHandler, Response } from "express";
import type { AppState } from "../appState.ts";
import { recordAudit } from "../audit.ts";
import { newUid } from "../cluster/identity.ts";
import {
	type InviteCodeRow,
	isSyntheticEmail,
	nowIso,
	syntheticEmailFor,
	type UserRow,
} from "../db/rows.ts";
import { syncBetterAuthUser } from "../db/sqlite.ts";
import { getLogger } from "../logging.ts";
import { clientCountry, clientIp, requestProtocol } from "../middleware/auth.ts";
import {
	ensurePermissions,
	hasPasskeyEnrolled,
	passkeyEnforcedFor,
} from "../permissions.ts";
import {
	consumeInviteAtomically,
	INVITE_COOKIE_NAME,
	resolveInviteTicket,
} from "./invites.ts";
import { hashPassword, verifyPassword } from "./passwords.ts";
import { COOKIE_NAME, SESSION_TTL_SECONDS } from "./sessions.ts";

const log = getLogger("app.better_auth");

export interface AuthRequestStore {
	ip: string;
	countryCode: string | null;
	path: string;
	/** Validated outwith Better Auth before the request enters Better Auth. */
	validatedInvite: InviteCodeRow | null;
	/** Populated once `user.create.before` atomically consumes `validatedInvite`. */
	consumedInvite?: InviteCodeRow | null;
	/** True only for server-side `registerWithInvite` calls that already consumed
	 * the invite atomically before calling `auth.api.signUpEmail`. */
	allowInternalCreate?: boolean;
	/** Marks `user.create.before` when the email is a synthetic placeholder. */
	syntheticEmail?: boolean;
	/** Callback invoked once the invite cookie has been spent. */
	clearInviteCookie?: () => void;
}

export const authRequestContext = new AsyncLocalStorage<AuthRequestStore>();

function uniqueUsername(state: AppState, preferred: string): string {
	const cleaned =
		preferred
			.trim()
			.replace(/\s+/g, "_")
			.replace(/[^a-zA-Z0-9_.-]/g, "")
			.slice(0, 48) || "user";
	const exists = (u: string) =>
		Boolean(
			state.db.get<{ id: number }>(
				"SELECT id FROM users WHERE username = $u",
				{ $u: u },
			),
		);
	if (!exists(cleaned)) return cleaned;
	for (let i = 2; i < 1000; i++) {
		const candidate = `${cleaned.slice(0, 42)}_${i}`;
		if (!exists(candidate)) return candidate;
	}
	return `${cleaned.slice(0, 36)}_${randomBytes(4).toString("hex")}`;
}

function buildAllowedHosts(state: AppState): string[] {
	const configured = state.settings.allowedHosts
		.split(",")
		.map((h) => h.trim())
		.filter(Boolean);
	if (configured.length > 0) return configured;
	return ["*"];
}

function resolveTrustedOrigins(
	state: AppState,
	request?: Request | globalThis.Request,
): string[] {
	const origins = new Set<string>();
	const isDev = state.settings.appEnv === "dev";
	if (isDev) {
		origins.add("http://localhost:5173");
		origins.add("http://127.0.0.1:5173");
		origins.add("http://localhost:8000");
		origins.add("http://127.0.0.1:8000");
	}
	if (state.settings.nodeUrl) {
		try {
			origins.add(new URL(state.settings.nodeUrl).origin);
		} catch {
			// ignore malformed NODE_URL
		}
	}
	const configuredHosts = state.settings.allowedHosts
		.split(",")
		.map((h) => h.trim())
		.filter(Boolean);
	if (configuredHosts.length > 0) {
		for (const h of configuredHosts) {
			origins.add(`https://${h}`);
			if (isDev) origins.add(`http://${h}`);
		}
		return [...origins];
	}
	// When ALLOWED_HOSTS is unconfigured, trust the host this request arrived at
	// (never arbitrary cross-site Origins like https://evil.example.com).
	if (request && "headers" in request) {
		const hostHeader =
			typeof request.headers.get === "function"
				? request.headers.get("host")
				: undefined;
		if (hostHeader) {
			origins.add(`https://${hostHeader}`);
			if (isDev) origins.add(`http://${hostHeader}`);
			else {
				// Support plain HTTP local harnesses / LAN deployments when ALLOWED_HOSTS is empty.
				try {
					const reqOrigin = new URL(request.url).origin;
					origins.add(reqOrigin);
				} catch {
					// ignore
				}
			}
		}
	}
	return [...origins];
}

export function isDiscordEnabled(state: AppState): boolean {
	return Boolean(
		state.settings.discordClientId && state.settings.discordClientSecret,
	);
}

export function createBetterAuth(state: AppState) {
	const secure = state.settings.appEnv !== "dev";
	const allowedHosts = buildAllowedHosts(state);
	const fallbackBaseUrl =
		state.settings.nodeUrl.replace(/\/+$/, "") ||
		(secure ? "https://localhost:8000" : "http://localhost:8000");

	const discordConfigured = isDiscordEnabled(state);

	return betterAuth({
		database: state.db.raw,
		secret: state.settings.secretKey,
		baseURL: state.settings.nodeUrl
			? state.settings.nodeUrl.replace(/\/+$/, "")
			: {
					allowedHosts,
					fallback: fallbackBaseUrl,
				},
		basePath: "/api/auth",
		trustedOrigins: (request) => resolveTrustedOrigins(state, request),
		emailAndPassword: {
			enabled: true,
			minPasswordLength: 12,
			password: {
				hash: (password) => hashPassword(password),
				verify: ({ password, hash }) => verifyPassword(password, hash),
			},
		},
		socialProviders: discordConfigured
			? {
					discord: {
						clientId: state.settings.discordClientId,
						clientSecret: state.settings.discordClientSecret,
						scope: ["identify", "email"],
						mapProfileToUser: (profile) => {
							const email =
								typeof profile.email === "string"
									? profile.email.trim().toLowerCase()
									: "";
							const rawUsername = (
								profile.username ||
								profile.global_name ||
								email.split("@")[0] ||
								"user"
							).trim();
							return {
								email,
								emailVerified: Boolean(profile.verified && email),
								name: profile.global_name || rawUsername,
								displayUsername: rawUsername,
								email_is_synthetic: 0,
							};
						},
					},
				}
			: {},
		user: {
			modelName: "users",
			fields: {
				emailVerified: "email_verified",
				createdAt: "created_at",
				updatedAt: "updated_at",
			},
			additionalFields: {
				uid: {
					type: "string",
					required: false,
					input: false,
				},
				password_hash: {
					type: "string",
					required: false,
					defaultValue: "",
					input: false,
					returned: false,
				},
				role: {
					type: "string",
					required: false,
					defaultValue: "user",
					input: false,
				},
				must_change_credentials: {
					type: "number",
					required: false,
					defaultValue: 0,
					input: false,
				},
				mfa_required: {
					type: "number",
					required: false,
					defaultValue: 0,
					input: false,
				},
				email_is_synthetic: {
					type: "number",
					required: false,
					defaultValue: 0,
					input: false,
				},
			},
		},
		session: {
			modelName: "auth_sessions",
			expiresIn: SESSION_TTL_SECONDS,
			fields: {
				userId: "user_id",
				expiresAt: "expires_at",
				ipAddress: "ip_address",
				userAgent: "user_agent",
				createdAt: "created_at",
				updatedAt: "updated_at",
			},
			additionalFields: {
				csrf_token: {
					type: "string",
					required: false,
					defaultValue: "",
					input: false,
					returned: false,
				},
				country_code: {
					type: "string",
					required: false,
					input: false,
				},
				last_seen_at: {
					type: "string",
					required: false,
					input: false,
				},
			},
		},
		account: {
			modelName: "auth_accounts",
			fields: {
				accountId: "account_id",
				providerId: "provider_id",
				userId: "user_id",
				accessToken: "access_token",
				refreshToken: "refresh_token",
				idToken: "id_token",
				accessTokenExpiresAt: "access_token_expires_at",
				refreshTokenExpiresAt: "refresh_token_expires_at",
				createdAt: "created_at",
				updatedAt: "updated_at",
			},
			accountLinking: {
				enabled: true,
				trustedProviders: ["discord"],
				// Needed so an account created with no manual email (synthetic
				// placeholder) can link a Discord account carrying a real email.
				allowDifferentEmails: true,
				allowUnlinkingAll: false,
			},
		},
		verification: {
			modelName: "auth_verifications",
			fields: {
				expiresAt: "expires_at",
				createdAt: "created_at",
				updatedAt: "updated_at",
			},
		},
		advanced: {
			database: {
				generateId: "serial",
				validateSchema: false,
			},
			useSecureCookies: false,
			defaultCookieAttributes: {
				httpOnly: true,
				sameSite: "lax",
				secure,
				path: "/",
			},
			cookies: {
				session_token: {
					name: COOKIE_NAME,
				},
			},
		},
		hooks: {
			before: createAuthMiddleware(async (ctx) => {
				const store = authRequestContext.getStore();
				const ip = store?.ip ?? "";
				const body = (ctx.body ?? {}) as Record<string, unknown>;

				// Direct calls to /sign-up/email must go through our standalone invite
				// gate (either internal `registerWithInvite` or a valid `fu_invite` cookie).
				if (ctx.path === "/sign-up/email" && !store?.allowInternalCreate) {
					if (!store?.validatedInvite) {
						throw new APIError("FORBIDDEN", {
							message: "invite code required to create an account",
						});
					}
				}

				if (ctx.path === "/sign-in/username") {
					const rawUser =
						typeof body.username === "string" ? body.username.trim() : "";
					if (rawUser) {
						if (!state.lockout.checkLoginAllowed(state.db, rawUser, ip)) {
							recordAudit(state.db, {
								actor: rawUser,
								action: "login.locked_out",
								ip,
							});
							throw new APIError("TOO_MANY_REQUESTS", {
								message: "too many attempts, try later",
							});
						}
						const row = state.db.get<UserRow>(
							"SELECT * FROM users WHERE username = $u",
							{ $u: rawUser },
						);
						if (row) {
							syncBetterAuthUser(state.db, row.id);
							if (
								passkeyEnforcedFor(state.db, row) &&
								hasPasskeyEnrolled(state.db, row.id)
							) {
								throw new APIError("FORBIDDEN", {
									message: "a passkey is required to sign in",
								});
							}
						}
					}
				}

				if (ctx.path === "/sign-in/email") {
					const rawEmail =
						typeof body.email === "string"
							? body.email.trim().toLowerCase()
							: "";
					if (isSyntheticEmail(rawEmail)) {
						throw new APIError("UNAUTHORIZED", {
							message: "invalid credentials",
						});
					}
					if (rawEmail) {
						if (!state.lockout.checkLoginAllowed(state.db, rawEmail, ip)) {
							recordAudit(state.db, {
								actor: rawEmail,
								action: "login.locked_out",
								ip,
							});
							throw new APIError("TOO_MANY_REQUESTS", {
								message: "too many attempts, try later",
							});
						}
						const row = state.db.get<UserRow>(
							"SELECT * FROM users WHERE LOWER(email) = $e AND email_is_synthetic = 0",
							{ $e: rawEmail },
						);
						if (!row) {
							throw new APIError("UNAUTHORIZED", {
								message: "invalid credentials",
							});
						}
						syncBetterAuthUser(state.db, row.id);
						if (
							passkeyEnforcedFor(state.db, row) &&
							hasPasskeyEnrolled(state.db, row.id)
						) {
							throw new APIError("FORBIDDEN", {
								message: "a passkey is required to sign in",
							});
						}
					}
				}

				if (
					ctx.path === "/two-factor/verify-totp" ||
					ctx.path === "/two-factor/verify-backup-code"
				) {
					if (ip && !state.lockout.checkLoginAllowed(state.db, ip, ip)) {
						throw new APIError("TOO_MANY_REQUESTS", {
							message: "too many attempts, try later",
						});
					}
				}
			}),
			after: createAuthMiddleware(async (ctx) => {
				const store = authRequestContext.getStore();
				const ip = store?.ip ?? "";
				const body = (ctx.body ?? {}) as Record<string, unknown>;
				const returned = ctx.context.returned;

				const isError =
					returned instanceof APIError ||
					(returned instanceof Response && returned.status >= 400);

				if (isError) {
					if (ctx.path === "/sign-in/username") {
						const rawUser =
							typeof body.username === "string" ? body.username.trim() : "";
						const status =
							returned instanceof APIError
								? returned.statusCode
								: returned instanceof Response
									? returned.status
									: 401;
						if (status === 401) {
							if (rawUser) {
								state.lockout.recordFailure(state.db, rawUser, "username");
							}
							if (ip) state.lockout.recordFailure(state.db, ip, "ip");
							recordAudit(state.db, {
								actor: rawUser || "unknown",
								action: "login.failure",
								ip,
							});
						}
					} else if (ctx.path === "/sign-in/email") {
						const rawEmail =
							typeof body.email === "string"
								? body.email.trim().toLowerCase()
								: "";
						const status =
							returned instanceof APIError
								? returned.statusCode
								: returned instanceof Response
									? returned.status
									: 401;
						if (status === 401) {
							if (rawEmail) {
								state.lockout.recordFailure(state.db, rawEmail, "username");
							}
							if (ip) state.lockout.recordFailure(state.db, ip, "ip");
							recordAudit(state.db, {
								actor: rawEmail || "unknown",
								action: "login.failure",
								ip,
							});
						}
					} else if (
						ctx.path === "/two-factor/verify-totp" ||
						ctx.path === "/two-factor/verify-backup-code"
					) {
						if (ip) state.lockout.recordFailure(state.db, ip, "ip");
						recordAudit(state.db, {
							actor: "mfa",
							action: "login.mfa_failure",
							ip,
						});
					}
				}
			}),
		},
		databaseHooks: {
			user: {
				create: {
					before: async (user) => {
						const store = authRequestContext.getStore();
						let consumed = store?.consumedInvite ?? null;

						if (!store?.allowInternalCreate) {
							if (!store?.validatedInvite) {
								throw new APIError("FORBIDDEN", {
									message: "invite code required to create an account",
								});
							}
							consumed = consumeInviteAtomically(
								state.db,
								store.validatedInvite.id,
							);
							if (!consumed) {
								throw new APIError("FORBIDDEN", {
									message: "invite code is invalid, expired, or already used",
								});
							}
							store.consumedInvite = consumed;
						}

						const synthetic = Boolean(
							store?.syntheticEmail ||
								user.email_is_synthetic ||
								isSyntheticEmail(user.email),
						);

						// OAuth sign-ups (e.g. Discord) must provide a real provider-derived email.
						if (!store?.allowInternalCreate && !store?.syntheticEmail && synthetic) {
							throw new APIError("BAD_REQUEST", {
								message:
									"OAuth provider did not supply a valid email address",
							});
						}

						const uid = newUid();
						const rawUsername =
							typeof user.username === "string" && user.username.trim()
								? user.username.trim()
								: typeof user.displayUsername === "string" &&
										user.displayUsername.trim()
									? user.displayUsername.trim()
									: user.name || "user";
						const finalUsername = store?.allowInternalCreate
							? rawUsername
							: uniqueUsername(state, rawUsername);
						const finalEmail = synthetic
							? syntheticEmailFor(uid)
							: user.email.trim().toLowerCase();

						return {
							data: {
								...user,
								uid,
								username: finalUsername,
								displayUsername: finalUsername,
								name: user.name || finalUsername,
								email: finalEmail,
								email_is_synthetic: synthetic ? 1 : 0,
								password_hash: "",
								role: consumed?.role === "master" ? "master" : "user",
								must_change_credentials: 0,
								mfa_required: 0,
							},
						};
					},
					after: async (user) => {
						const store = authRequestContext.getStore();
						const userId = Number(user.id);
						const role =
							(user as unknown as { role?: string }).role === "master"
								? "master"
								: "user";
						const consumed = store?.consumedInvite;

						ensurePermissions(state.db, userId, {
							master: role === "master",
						});
						if (consumed) {
							if (role !== "master") {
								state.db.run(
									"UPDATE permissions SET can_upload = $u WHERE user_id = $id",
									{
										$u: consumed.can_upload ? 1 : 0,
										$id: userId,
									},
								);
							}
							if (consumed.quota_bytes !== null) {
								state.db.run(
									"UPDATE permissions SET quota_bytes = $q WHERE user_id = $id",
									{
										$q: consumed.quota_bytes,
										$id: userId,
									},
								);
							}
							recordAudit(state.db, {
								actor: String(
									(user as unknown as { username?: string }).username ??
										user.name,
								),
								action: "user.created_via_invite",
								target: `invite:${consumed.id}`,
								ip: store?.ip,
							});
						}
						store?.clearInviteCookie?.();
					},
				},
			},
			account: {
				create: {
					after: async (account) => {
						const userId = Number(account.userId);
						// Mirror credential password hashes onto users.password_hash so
						// cluster replication and legacy checks stay in step.
						if (account.providerId === "credential" && account.password) {
							state.db.run(
								"UPDATE users SET password_hash = $h, updated_at = $now WHERE id = $id",
								{
									$h: account.password,
									$now: nowIso(),
									$id: userId,
								},
							);
						}
						// When an existing email-less user links Discord, derive their
						// email from Discord's /users/@me endpoint automatically.
						if (account.providerId === "discord" && account.accessToken) {
							const user = state.db.get<UserRow>(
								"SELECT * FROM users WHERE id = $id",
								{ $id: userId },
							);
							if (user && (user.email_is_synthetic || !user.email)) {
								try {
									const resp = await fetch(
										"https://discord.com/api/v10/users/@me",
										{
											headers: {
												Authorization: `Bearer ${account.accessToken}`,
											},
											signal: AbortSignal.timeout(5_000),
										},
									);
									if (resp.ok) {
										const profile = (await resp.json()) as {
											email?: string | null;
											verified?: boolean;
										};
										const discordEmail = profile.email?.trim().toLowerCase();
										if (discordEmail) {
											const collision = state.db.get<{ id: number }>(
												"SELECT id FROM users WHERE LOWER(email) = $e AND id != $id",
												{ $e: discordEmail, $id: userId },
											);
											if (!collision) {
												state.db.run(
													`UPDATE users
                              SET email = $email,
                                  email_verified = $verified,
                                  email_is_synthetic = 0,
                                  updated_at = $now
                            WHERE id = $id`,
													{
														$email: discordEmail,
														$verified: profile.verified ? 1 : 0,
														$now: nowIso(),
														$id: userId,
													},
												);
											}
										}
									}
								} catch (err) {
									log.warning(
										`failed to fetch Discord email on account link user_id=${userId}: ${err instanceof Error ? err.message : String(err)}`,
									);
								}
							}
						}
					},
				},
			},
			session: {
				create: {
					before: async (session) => {
						const store = authRequestContext.getStore();
						const now = nowIso();
						return {
							data: {
								...session,
								ipAddress: store?.ip || session.ipAddress || null,
								country_code: store?.countryCode ?? null,
								csrf_token: randomBytes(32).toString("base64url"),
								last_seen_at: now,
							},
						};
					},
					after: async (session) => {
						const store = authRequestContext.getStore();
						const user = state.db.get<UserRow>(
							"SELECT * FROM users WHERE id = $id",
							{ $id: Number(session.userId) },
						);
						if (user) {
							state.lockout.resetSuccess(state.db, user.username);
							if (user.email && !user.email_is_synthetic) {
								state.lockout.resetSuccess(state.db, user.email.toLowerCase());
							}
							recordAudit(state.db, {
								actor: user.username,
								action: "login.success",
								ip: store?.ip || session.ipAddress || undefined,
							});
						}
					},
				},
			},
		},
		plugins: [
			username({
				minUsernameLength: 1,
				maxUsernameLength: 64,
				usernameValidator: (u) => u.trim().length > 0,
				usernameNormalization: false,
				schema: {
					user: {
						fields: {
							displayUsername: "display_username",
						},
					},
				},
			}),
			twoFactor({
				issuer: "FileUpload",
				schema: {
					user: {
						fields: {
							twoFactorEnabled: "two_factor_enabled",
						},
					},
					twoFactor: {
						modelName: "auth_two_factor",
						fields: {
							backupCodes: "backup_codes",
							userId: "user_id",
							failedVerificationCount: "failed_verification_count",
							lockedUntil: "locked_until",
						},
					},
				},
			}),
			passkey({
				rpName: "FileUpload",
				schema: {
					passkey: {
						modelName: "auth_passkeys",
						fields: {
							publicKey: "public_key",
							userId: "user_id",
							credentialID: "credential_id",
							deviceType: "device_type",
							backedUp: "backed_up",
							createdAt: "created_at",
						},
					},
				},
			}),
		],
	});
}

export type BetterAuthInstance = ReturnType<typeof createBetterAuth>;

/** Wraps Better Auth's Node handler with proxy-aware IP/country resolution and
 * standalone invite ticket verification (outwith Better Auth). */
export function createBetterAuthExpressHandler(
	state: AppState,
): RequestHandler {
	const nodeHandler = toNodeHandler(state.betterAuth);
	return (req: Request, res: Response): void => {
		const ip = clientIp(state, req);
		const countryCode = clientCountry(state, req);
		const inviteCookie = req.cookies?.[INVITE_COOKIE_NAME] as
			| string
			| undefined;
		const validatedInvite = resolveInviteTicket(state, inviteCookie);

		// When TRUST_PROXY is enabled, ensure Better Auth sees the real external
		// scheme when constructing OAuth redirect_uri URLs behind reverse proxies.
		if (state.settings.trustProxy && !req.headers["x-forwarded-proto"]) {
			req.headers["x-forwarded-proto"] = requestProtocol(state.settings, req);
		}

		void authRequestContext.run(
			{
				ip,
				countryCode,
				path: req.path,
				validatedInvite,
				clearInviteCookie: () => {
					if (!res.headersSent) {
						res.clearCookie(INVITE_COOKIE_NAME, { path: "/" });
					}
				},
			},
			() => nodeHandler(req, res),
		);
	};
}

export { fromNodeHeaders };

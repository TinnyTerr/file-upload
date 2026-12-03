import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { passkey } from "@better-auth/passkey";
import { APIError, betterAuth } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import { admin, twoFactor, username } from "better-auth/plugins";
import { adminAc, userAc } from "better-auth/plugins/admin/access";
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
import {
	clientCountry,
	clientIp,
	requestProtocol,
} from "../middleware/auth.ts";
import {
	ensurePermissions,
	hasPasskeyEnrolled,
	mfaEnforcedFor,
	type PermissionFlag,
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

export const PASSKEY_REAUTH_PREFIX = "passkey-reauth:";
export const PASSKEY_REAUTH_TTL_MS = 5 * 60 * 1000;

const MASTER_CAPABILITY_FLAGS: PermissionFlag[] = [
	"can_upload",
	"can_upload_client_encrypted",
	"can_delete",
	"can_regenerate_links",
	"can_delete_links",
	"can_create_directories",
	"can_manage_lifecycle",
	"can_use_api_keys",
	"can_view_admin",
	"can_manage_users",
	"can_manage_storage",
	"can_manage_api_keys",
	"can_use_torrents",
	"can_manage_cluster",
	"can_watch_media",
];

function normalizeAppRole(role: unknown): "master" | "user" {
	return role === "master" || role === "admin" ? "master" : "user";
}

function accountHasPassword(state: AppState, userId: number): boolean {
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

function readCookieFromHeaders(
	headers: Headers | undefined,
	name: string,
): string | undefined {
	const raw = headers?.get("cookie");
	if (!raw) return undefined;
	for (const part of raw.split(";")) {
		const eq = part.indexOf("=");
		if (eq === -1) continue;
		const k = part.slice(0, eq).trim();
		if (k === name) {
			try {
				return decodeURIComponent(part.slice(eq + 1).trim());
			} catch {
				return part.slice(eq + 1).trim();
			}
		}
	}
	return undefined;
}

export interface AuthRequestStore {
	ip: string;
	countryCode: string | null;
	path: string;
	sessionCookie?: string;
	/** Validated outwith Better Auth before the request enters Better Auth. */
	validatedInvite: InviteCodeRow | null;
	/** Populated once `user.create.before` atomically consumes `validatedInvite`. */
	consumedInvite?: InviteCodeRow | null;
	/** True only for server-side `registerWithInvite` calls that already consumed
	 * the invite atomically before calling `auth.api.signUpEmail`. */
	allowInternalCreate?: boolean;
	/** Marks `user.create.before` when the email is a synthetic placeholder. */
	syntheticEmail?: boolean;
	/** User identified by the pending `two_factor` cookie during 2FA sign-in. */
	twoFactorSignInUser?: UserRow | null;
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
			state.db.get<{ id: number }>("SELECT id FROM users WHERE username = $u", {
				$u: u,
			}),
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
	const singleConfiguredHost =
		allowedHosts.length === 1 && !allowedHosts[0]?.includes("*")
			? allowedHosts[0]?.split(":")[0]
			: undefined;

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
		// LockoutPolicy (state.lockout) owns per-username and per-IP auth throttling.
		rateLimit: {
			enabled: false,
		},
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
			freshAge: 0,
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

				if (ctx.path === "/passkey/generate-register-options") {
					const rawSessionCookie =
						store?.sessionCookie ??
						readCookieFromHeaders(ctx.headers, COOKIE_NAME);
					const sessionRow = state.sessionManager.resolve(
						state.db,
						rawSessionCookie,
					);
					if (sessionRow && accountHasPassword(state, sessionRow.user_id)) {
						const reauth = state.db.get<{ id: number }>(
							"SELECT id FROM auth_verifications WHERE identifier = $id AND expires_at > $now",
							{
								$id: `${PASSKEY_REAUTH_PREFIX}${sessionRow.token}`,
								$now: nowIso(),
							},
						);
						if (!reauth) {
							throw new APIError("UNAUTHORIZED", {
								message: "password re-authentication required",
							});
						}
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
							const refreshed =
								state.db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
									$id: row.id,
								}) ?? row;
							if (
								hasPasskeyEnrolled(state.db, refreshed.id) &&
								(passkeyEnforcedFor(state.db, refreshed) ||
									(mfaEnforcedFor(state.db, refreshed) &&
										!refreshed.two_factor_enabled))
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
						const refreshed =
							state.db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
								$id: row.id,
							}) ?? row;
						if (
							hasPasskeyEnrolled(state.db, refreshed.id) &&
							(passkeyEnforcedFor(state.db, refreshed) ||
								(mfaEnforcedFor(state.db, refreshed) &&
									!refreshed.two_factor_enabled))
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
					const rawSessionCookie =
						store?.sessionCookie ??
						readCookieFromHeaders(ctx.headers, COOKIE_NAME);
					const activeSession = state.sessionManager.resolve(
						state.db,
						rawSessionCookie,
					);

					let signInUser: UserRow | null = null;
					if (!activeSession) {
						const twoFactorCookie = ctx.context.createAuthCookie("two_factor");
						const signedTwoFactor = await ctx.getSignedCookie(
							twoFactorCookie.name,
							ctx.context.secret,
						);
						if (signedTwoFactor) {
							const verif = state.db.get<{
								value: string;
								expires_at: string;
							}>(
								"SELECT value, expires_at FROM auth_verifications WHERE identifier = $id",
								{ $id: signedTwoFactor },
							);
							if (verif && new Date(verif.expires_at).getTime() > Date.now()) {
								signInUser =
									state.db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
										$id: Number(verif.value),
									}) ?? null;
							}
						}
					}
					if (store) {
						store.twoFactorSignInUser = signInUser;
					}

					if (signInUser) {
						if (
							!state.lockout.checkLoginAllowed(
								state.db,
								signInUser.username,
								ip,
							)
						) {
							recordAudit(state.db, {
								actor: signInUser.username,
								action: "login.locked_out",
								ip,
							});
							throw new APIError("TOO_MANY_REQUESTS", {
								message: "too many attempts, try later",
							});
						}
						if (ctx.path === "/two-factor/verify-totp") {
							const submittedCode =
								typeof body.code === "string" ? body.code.trim() : "";
							const tfRow = state.db.get<{
								totp_last_step: number | null;
								totp_last_code: string | null;
							}>(
								"SELECT totp_last_step, totp_last_code FROM auth_two_factor WHERE user_id = $id AND verified = 1",
								{ $id: signInUser.id },
							);
							const currentStep = Math.floor(Date.now() / 30_000);
							if (
								tfRow &&
								submittedCode &&
								tfRow.totp_last_code === submittedCode &&
								tfRow.totp_last_step !== null &&
								currentStep - tfRow.totp_last_step <= 2
							) {
								state.lockout.recordFailure(
									state.db,
									signInUser.username,
									"username",
								);
								if (ip) state.lockout.recordFailure(state.db, ip, "ip");
								recordAudit(state.db, {
									actor: signInUser.username,
									action: "login.mfa_replay_rejected",
									ip,
								});
								throw new APIError("UNAUTHORIZED", {
									message: "Invalid code",
								});
							}
						}
					} else if (ip && !state.lockout.checkLoginAllowed(state.db, ip, ip)) {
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
						const tfUser = store?.twoFactorSignInUser ?? null;
						const status =
							returned instanceof APIError
								? returned.statusCode
								: returned instanceof Response
									? returned.status
									: 401;
						if (status === 401 || status === 400) {
							if (tfUser) {
								state.lockout.recordFailure(
									state.db,
									tfUser.username,
									"username",
								);
							}
							if (ip) state.lockout.recordFailure(state.db, ip, "ip");
							recordAudit(state.db, {
								actor: tfUser?.username ?? "mfa",
								action: "login.mfa_failure",
								ip,
							});
						}
					}
				} else {
					if (ctx.path === "/two-factor/verify-totp") {
						const submittedCode =
							typeof body.code === "string" ? body.code.trim() : "";
						const ctxUserId = Number(
							ctx.context.newSession?.user?.id ??
								ctx.context.session?.user?.id ??
								0,
						);
						const targetUserId =
							store?.twoFactorSignInUser?.id ?? (ctxUserId || null);
						if (targetUserId && submittedCode) {
							state.db.run(
								`UPDATE auth_two_factor
                    SET totp_last_step = $step,
                        totp_last_code = $code
                  WHERE user_id = $uid`,
								{
									$step: Math.floor(Date.now() / 30_000),
									$code: submittedCode,
									$uid: targetUserId,
								},
							);
						}
					} else if (ctx.path === "/passkey/verify-registration") {
						const rawSessionCookie =
							store?.sessionCookie ??
							readCookieFromHeaders(ctx.headers, COOKIE_NAME);
						const activeSession = state.sessionManager.resolve(
							state.db,
							rawSessionCookie,
						);
						if (activeSession) {
							state.db.run(
								"DELETE FROM auth_verifications WHERE identifier = $id",
								{
									$id: `${PASSKEY_REAUTH_PREFIX}${activeSession.token}`,
								},
							);
						}
					}
				}
			}),
		},
		databaseHooks: {
			user: {
				create: {
					before: async (user) => {
						const store = authRequestContext.getStore();
						const isAdminCreate = store?.path === "/admin/create-user";
						let consumed = store?.consumedInvite ?? null;

						if (!store?.allowInternalCreate && !isAdminCreate) {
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
						if (
							!store?.allowInternalCreate &&
							!isAdminCreate &&
							!store?.syntheticEmail &&
							synthetic
						) {
							throw new APIError("BAD_REQUEST", {
								message: "OAuth provider did not supply a valid email address",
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
						const resolvedRole = consumed
							? normalizeAppRole(consumed.role)
							: normalizeAppRole((user as unknown as { role?: unknown }).role);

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
								role: resolvedRole,
								must_change_credentials: 0,
								mfa_required: 0,
							},
						};
					},
					after: async (user) => {
						const store = authRequestContext.getStore();
						const userId = Number(user.id);
						const role = normalizeAppRole(
							(user as unknown as { role?: unknown }).role,
						);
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
				update: {
					before: async (data) => {
						const patch = { ...data } as Record<string, unknown>;
						if (patch.role !== undefined) {
							patch.role = normalizeAppRole(patch.role);
						}
						return { data: patch };
					},
					after: async (user) => {
						const userId = Number(user.id);
						const role = normalizeAppRole(
							(user as unknown as { role?: unknown }).role,
						);
						const perm = ensurePermissions(state.db, userId, {
							master: role === "master",
						});
						if (role === "master") {
							state.db.run(
								`UPDATE permissions SET ${MASTER_CAPABILITY_FLAGS.map((c) => `${c} = 1`).join(", ")} WHERE user_id = $id`,
								{ $id: perm.user_id },
							);
						}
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
				update: {
					after: async (account) => {
						const userId = Number(account.userId);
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
						if (!user) return;
						// Credential sign-in creates a transient session that `twoFactor`
						// immediately deletes when `two_factor_enabled` is on. Only reset
						// lockout counters and audit `login.success` once the full sign-in
						// ceremony has completed.
						const isTransientPre2fa =
							Boolean(user.two_factor_enabled) &&
							(store?.path === "/sign-in/username" ||
								store?.path === "/sign-in/email");
						if (isTransientPre2fa) return;

						state.lockout.resetSuccess(state.db, user.username);
						if (user.email && !user.email_is_synthetic) {
							state.lockout.resetSuccess(state.db, user.email.toLowerCase());
						}
						recordAudit(state.db, {
							actor: user.username,
							action: "login.success",
							ip: store?.ip || session.ipAddress || undefined,
						});
					},
				},
			},
		},
		plugins: [
			admin({
				defaultRole: "user",
				adminRoles: ["master", "admin"],
				roles: {
					master: adminAc,
					admin: adminAc,
					user: userAc,
				},
				schema: {
					user: {
						fields: {
							banReason: "ban_reason",
							banExpires: "ban_expires",
						},
					},
					session: {
						fields: {
							impersonatedBy: "impersonated_by",
						},
					},
				},
			}),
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
				...(singleConfiguredHost ? { rpID: singleConfiguredHost } : {}),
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
		const sessionCookie = req.cookies?.[COOKIE_NAME] as string | undefined;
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
				sessionCookie,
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

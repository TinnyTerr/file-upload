import { ApiError, api, getCsrfToken, setCsrfToken } from "public/src/config/api";
import type { CurrentUser } from "public/src/features/account/types";
import { authClient } from "public/src/lib/authClient";

export interface SessionResponse {
	csrf_token: string;
	must_change_credentials: boolean;
	force_mfa_enrollment: boolean;
}

export interface MfaRequiredResponse {
	status: "mfa_required";
	methods: ("totp" | "webauthn")[];
}

export type LoginResponse = SessionResponse | MfaRequiredResponse;

export function isMfaRequired(res: LoginResponse): res is MfaRequiredResponse {
	return (res as MfaRequiredResponse).status === "mfa_required";
}

interface BetterAuthSignInResult {
	twoFactorRedirect?: boolean;
	twoFactorMethods?: string[];
	token?: string;
}

async function hydrateSessionState(): Promise<SessionResponse> {
	try {
		const me = await api.get<CurrentUser>("/account/me");
		let forceMfa = false;
		if (me.role === "master") {
			try {
				const mfa = await api.get<{ credentials: unknown[] }>("/account/mfa");
				forceMfa = mfa.credentials.length === 0;
			} catch {
				// Non-fatal; RequireAuth still enforces hard MFA requirements.
			}
		}
		return {
			csrf_token: getCsrfToken() ?? "",
			must_change_credentials: !!me.must_change_credentials,
			force_mfa_enrollment: forceMfa,
		};
	} catch (err) {
		if (err instanceof ApiError && err.status === 403) {
			const detail = typeof err.detail === "string" ? err.detail : "";
			if (detail === "must change credentials") {
				return {
					csrf_token: getCsrfToken() ?? "",
					must_change_credentials: true,
					force_mfa_enrollment: false,
				};
			}
			if (
				detail === "mfa enrollment required" ||
				detail === "passkey enrollment required"
			) {
				return {
					csrf_token: getCsrfToken() ?? "",
					must_change_credentials: false,
					force_mfa_enrollment: true,
				};
			}
		}
		throw err;
	}
}

export interface VerifiedInvite {
	valid: boolean;
	role: string;
	expires_at: string | null;
	discord_enabled: boolean;
}

export const authService = {
	config: () => api.get<{ discord_enabled: boolean }>("/auth/config"),

	verifyInvite: (code: string) =>
		api.post<VerifiedInvite>("/invites/verify", {
			json: { code: code.trim() },
		}),

	registerWithInvite: async (body: {
		invite_code: string;
		username: string;
		password: string;
		email?: string;
	}): Promise<SessionResponse> => {
		await api.post("/invites/register", {
			json: {
				invite_code: body.invite_code.trim(),
				username: body.username.trim(),
				password: body.password,
				...(body.email?.trim() ? { email: body.email.trim() } : {}),
			},
		});
		return hydrateSessionState();
	},

	login: async (
		identifier: string,
		password: string,
	): Promise<LoginResponse> => {
		const trimmed = identifier.trim();
		const res = trimmed.includes("@")
			? await api.post<BetterAuthSignInResult>("/auth/sign-in/email", {
					json: { email: trimmed, password },
				})
			: await api.post<BetterAuthSignInResult>("/auth/sign-in/username", {
					json: { username: trimmed, password },
				});
		if (res?.twoFactorRedirect) {
			return {
				status: "mfa_required",
				methods: ["totp", "webauthn"],
			};
		}
		return hydrateSessionState();
	},

	logout: async () => {
		try {
			await api.post("/auth/logout");
		} finally {
			setCsrfToken(null);
		}
	},

	verifyTotp: async (code: string): Promise<SessionResponse> => {
		const trimmed = code.trim();
		if (/^\d{6}$/.test(trimmed)) {
			await api.post("/auth/two-factor/verify-totp", {
				json: { code: trimmed },
			});
		} else {
			await api.post("/auth/two-factor/verify-backup-code", {
				json: { code: trimmed },
			});
		}
		return hydrateSessionState();
	},

	loginWithPasskey: async (): Promise<SessionResponse> => {
		const res = await authClient.signIn.passkey();
		if (res.error) {
			throw new ApiError(
				res.error.status || 401,
				res.error.message || "Passkey authentication failed",
			);
		}
		return hydrateSessionState();
	},

	loginWithDiscord: async (callbackURL: string): Promise<void> => {
		const res = await authClient.signIn.social({
			provider: "discord",
			callbackURL,
		});
		if (res.error) {
			throw new ApiError(
				res.error.status || 400,
				res.error.message || "Discord sign-in failed",
			);
		}
	},
};

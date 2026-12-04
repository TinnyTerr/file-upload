import { ApiError, api } from "public/src/config/api";
import { authClient } from "public/src/lib/authClient";

export interface MfaCredential {
	id: string;
	raw_id?: string;
	kind: "totp" | "webauthn";
	label: string | null;
	created_at: string;
	updated_at: string | null;
}

export interface ConnectedAccount {
	id: string;
	provider_id: string;
	account_id: string;
	created_at: string;
}

export interface MfaOverview {
	credentials: MfaCredential[];
	has_password: boolean;
	discord_enabled: boolean;
	connected_accounts: ConnectedAccount[];
}

interface BetterAuthEnableTotpResponse {
	method: string;
	totpURI?: string;
	backupCodes?: string[];
}

function extractSecretFromTotpUri(totpUri: string): string {
	try {
		return new URL(totpUri).searchParams.get("secret") ?? "";
	} catch {
		return "";
	}
}

export const mfaService = {
	overview: () => api.get<MfaOverview>("/account/mfa"),

	list: () =>
		api
			.get<{ credentials: MfaCredential[] }>("/account/mfa")
			.then((r) => r.credentials),

	totpSetup: async (current_password: string) => {
		const res = await api.post<BetterAuthEnableTotpResponse>(
			"/auth/two-factor/enable",
			{
				json: { password: current_password, method: "totp" },
			},
		);
		const otpauth_url = res.totpURI ?? "";
		return {
			secret: extractSecretFromTotpUri(otpauth_url),
			otpauth_url,
			backup_codes: res.backupCodes ?? [],
		};
	},

	totpConfirm: async (body: { code: string }) => {
		const res = await api.post<{ token?: string }>(
			"/auth/two-factor/verify-totp",
			{
				json: { code: body.code },
			},
		);
		// Better Auth rotates the session cookie on first 2FA enablement; fetch a
		// lightweight authenticated GET so api.ts refreshes X-CSRF-Token in step.
		await api.get("/account/mfa");
		return res;
	},

	remove: (id: string, current_password?: string) =>
		api.delete<{ status: string }>(`/account/mfa/${encodeURIComponent(id)}`, {
			json: current_password ? { current_password } : {},
		}),

	passkeyRegister: async (current_password?: string, label?: string) => {
		await api.post("/account/mfa/reauth", {
			json: current_password ? { current_password } : {},
		});
		const res = await authClient.passkey.addPasskey({
			name: label,
		});
		if (res.error) {
			throw new ApiError(
				res.error.status || 400,
				res.error.message || "Failed to register passkey",
			);
		}
		return res.data;
	},

	linkDiscord: async (callbackURL: string) => {
		const res = await authClient.linkSocial({
			provider: "discord",
			callbackURL,
		});
		if (res.error) {
			throw new ApiError(
				res.error.status || 400,
				res.error.message || "Failed to link Discord",
			);
		}
	},

	unlinkDiscord: async (accountId: string) => {
		const res = await authClient.unlinkAccount({
			accountId,
		});
		if (res.error) {
			throw new ApiError(
				res.error.status || 400,
				res.error.message || "Failed to unlink Discord",
			);
		}
	},
};

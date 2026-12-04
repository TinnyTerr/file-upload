import { useReducer } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { MFA_SETUP_PATH } from "public/src/components/layout/guards";
import { ApiError, errorMessage } from "public/src/config/api";
import { safeInternalPath } from "public/src/lib/redirect";
import {
	authService,
	isMfaRequired,
	type SessionResponse,
} from "../services/authService";
import { useAuth } from "./auth";

interface LocationState {
	from?: string;
}

type LoginState =
	| { step: "idle" }
	| { step: "password_submitting" }
	| { step: "mfa_required"; methods: ("totp" | "webauthn")[] }
	| { step: "mfa_submitting"; methods: ("totp" | "webauthn")[] }
	| { step: "passkey_submitting" }
	| { step: "discord_submitting" };

type Action =
	| { type: "password_submitting" }
	| { type: "mfa_required"; methods: ("totp" | "webauthn")[] }
	| { type: "mfa_submitting" }
	| { type: "passkey_submitting" }
	| { type: "discord_submitting" }
	| { type: "reset" };

function reducer(state: LoginState, action: Action): LoginState {
	switch (action.type) {
		case "password_submitting":
			return { step: "password_submitting" };
		case "mfa_required":
			return {
				step: "mfa_required",
				methods: action.methods,
			};
		case "mfa_submitting":
			return state.step === "mfa_required" || state.step === "mfa_submitting"
				? {
						step: "mfa_submitting",
						methods: state.methods,
					}
				: state;
		case "passkey_submitting":
			return { step: "passkey_submitting" };
		case "discord_submitting":
			return { step: "discord_submitting" };
		case "reset":
			return { step: "idle" };
		default:
			return state;
	}
}

export function useLogin() {
	const { refresh } = useAuth();
	const navigate = useNavigate();
	const location = useLocation();
	const [state, dispatch] = useReducer(reducer, { step: "idle" });
	const [error, setErrorRaw] = useReducer(
		(_: string | null, v: string | null) => v,
		null,
	);

	function setError(msg: string | null) {
		setErrorRaw(msg);
	}

	function resolveNextPath(): string {
		const next = safeInternalPath(
			new URLSearchParams(location.search).get("next"),
		);
		return next ?? (location.state as LocationState)?.from ?? "/files";
	}

	async function land(res: SessionResponse) {
		await refresh();
		// `?next=` beats the router's own `state.from`: it survives a full page
		// load, which is how the OAuth consent page arrives here (the third-party
		// app navigated the browser, so there is no router state to carry). Both
		// still lose to the two forced-interstitial destinations.
		const dest = res.must_change_credentials
			? "/account/change"
			: res.force_mfa_enrollment
				? MFA_SETUP_PATH
				: resolveNextPath();
		toast.success("Welcome back");
		navigate(dest, { replace: true });
	}

	async function login(identifier: string, password: string) {
		dispatch({ type: "password_submitting" });
		setError(null);
		try {
			const res = await authService.login(identifier, password);
			if (isMfaRequired(res)) {
				dispatch({
					type: "mfa_required",
					methods: res.methods,
				});
				return;
			}
			await land(res);
		} catch (err) {
			let msg = errorMessage(err);
			if (err instanceof ApiError) {
				if (err.status === 401) msg = "Invalid username or password.";
				else if (err.status === 429)
					msg = "Too many attempts — try again later.";
			}
			setError(msg);
			dispatch({ type: "reset" });
		}
	}

	async function verifyOtp(code: string) {
		if (state.step !== "mfa_required" && state.step !== "mfa_submitting")
			return;
		const methods = state.methods;
		dispatch({ type: "mfa_submitting" });
		setError(null);
		try {
			const res = await authService.verifyTotp(code);
			await land(res);
		} catch (err) {
			setError(
				err instanceof ApiError && err.status === 401
					? "Invalid code."
					: errorMessage(err),
			);
			dispatch({ type: "mfa_required", methods });
		}
	}

	async function loginWithPasskey() {
		dispatch({ type: "passkey_submitting" });
		setError(null);
		try {
			const res = await authService.loginWithPasskey();
			await land(res);
		} catch (err) {
			setError(errorMessage(err));
			dispatch({ type: "reset" });
		}
	}

	async function loginWithDiscord() {
		dispatch({ type: "discord_submitting" });
		setError(null);
		try {
			await authService.loginWithDiscord(resolveNextPath());
		} catch (err) {
			setError(errorMessage(err));
			dispatch({ type: "reset" });
		}
	}

	async function registerWithInvite(input: {
		inviteCode: string;
		username: string;
		password: string;
		email?: string;
	}): Promise<boolean> {
		dispatch({ type: "password_submitting" });
		setError(null);
		try {
			const res = await authService.registerWithInvite({
				invite_code: input.inviteCode,
				username: input.username,
				password: input.password,
				email: input.email,
			});
			await refresh();
			const dest = res.must_change_credentials
				? "/account/change"
				: res.force_mfa_enrollment
					? MFA_SETUP_PATH
					: resolveNextPath();
			toast.success("Account created");
			navigate(dest, { replace: true });
			return true;
		} catch (err) {
			setError(errorMessage(err));
			dispatch({ type: "reset" });
			return false;
		}
	}

	return {
		state,
		error,
		setError,
		login,
		verifyOtp,
		loginWithPasskey,
		loginWithDiscord,
		registerWithInvite,
		submitting: state.step === "password_submitting",
	};
}

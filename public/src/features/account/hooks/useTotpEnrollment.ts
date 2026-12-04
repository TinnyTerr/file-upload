import { useState } from "react";
import { errorMessage } from "public/src/config/api";
import { mfaService } from "../services/mfaService";

type EnrollState =
	| { step: "idle" }
	| {
			step: "secret-issued";
			secret: string;
			otpauthUrl: string;
			backupCodes: string[];
	  }
	| {
			step: "confirming";
			secret: string;
			otpauthUrl: string;
			backupCodes: string[];
	  }
	| { step: "done"; backupCodes: string[] };

export function useTotpEnrollment(onEnrolled: () => void) {
	const [state, setState] = useState<EnrollState>({ step: "idle" });
	const [error, setError] = useState<string | null>(null);

	const start = async (currentPassword: string) => {
		setError(null);
		try {
			const { secret, otpauth_url, backup_codes } =
				await mfaService.totpSetup(currentPassword);
			setState({
				step: "secret-issued",
				secret,
				otpauthUrl: otpauth_url,
				backupCodes: backup_codes,
			});
		} catch (err) {
			setError(errorMessage(err));
		}
	};

	const confirm = async (code: string, _label?: string) => {
		if (state.step !== "secret-issued" && state.step !== "confirming") return;
		const backupCodes = state.backupCodes;
		setState({
			step: "confirming",
			secret: state.secret,
			otpauthUrl: state.otpauthUrl,
			backupCodes,
		});
		setError(null);
		try {
			await mfaService.totpConfirm({ code });
			setState({ step: "done", backupCodes });
			onEnrolled();
		} catch (err) {
			setState({
				step: "secret-issued",
				secret: state.secret,
				otpauthUrl: state.otpauthUrl,
				backupCodes,
			});
			setError(errorMessage(err));
		}
	};

	const reset = () => {
		setState({ step: "idle" });
		setError(null);
	};

	return { state, error, start, confirm, reset };
}

import { useState } from "react";
import { errorMessage } from "public/src/config/api";
import { mfaService } from "../services/mfaService";

export function usePasskeyEnrollment(onEnrolled: () => void) {
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const register = async (currentPassword?: string, label?: string) => {
		setSubmitting(true);
		setError(null);
		try {
			await mfaService.passkeyRegister(currentPassword, label);
			onEnrolled();
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setSubmitting(false);
		}
	};

	return { register, submitting, error };
}

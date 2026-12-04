import { AlertCircle, Fingerprint, KeyRound, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Button } from "public/src/components/ui/button";
import { Input } from "public/src/components/ui/input";
import { Label } from "public/src/components/ui/label";

export function SecondFactorStep({
	methods,
	submitting,
	error,
	onVerifyOtp,
	onUsePasskey,
}: {
	methods: ("totp" | "webauthn")[];
	submitting: boolean;
	error: string | null;
	onVerifyOtp: (code: string) => void;
	onUsePasskey: () => void;
}) {
	const [code, setCode] = useState("");
	const [useBackup, setUseBackup] = useState(false);

	return (
		<div className="space-y-4">
			<div className="flex flex-col items-center gap-2 text-center">
				<div className="flex size-10 items-center justify-center rounded-full bg-primary/10">
					{useBackup ? (
						<KeyRound className="size-5 text-primary" />
					) : (
						<ShieldCheck className="size-5 text-primary" />
					)}
				</div>
				<p className="text-sm font-medium text-foreground">
					{useBackup ? "Enter a backup code" : "Enter your verification code"}
				</p>
				<p className="text-xs text-muted-foreground">
					{useBackup
						? "Enter one of your single-use recovery codes."
						: "Open your authenticator app and enter the 6-digit code."}
				</p>
			</div>

			{methods.includes("totp") && (
				<form
					className="space-y-3"
					onSubmit={(e) => {
						e.preventDefault();
						onVerifyOtp(code);
					}}
				>
					<div className="space-y-1.5">
						<Label htmlFor="otp">
							{useBackup ? "Backup code" : "Verification code"}
						</Label>
						{useBackup ? (
							<Input
								id="otp"
								name="backup-code"
								autoFocus
								spellCheck={false}
								autoCapitalize="none"
								autoCorrect="off"
								autoComplete="one-time-code"
								enterKeyHint="done"
								value={code}
								onChange={(e) => setCode(e.target.value.trim())}
								placeholder="xxxxx-xxxxx"
								aria-invalid={!!error}
								required
							/>
						) : (
							<Input
								id="otp"
								name="otp"
								autoFocus
								inputMode="numeric"
								autoComplete="one-time-code"
								enterKeyHint="done"
								value={code}
								onChange={(e) => {
									const next = e.target.value.replace(/\D/g, "").slice(0, 6);
									setCode(next);
									if (next.length === 6) onVerifyOtp(next);
								}}
								placeholder="123456"
								aria-invalid={!!error}
								required
							/>
						)}
					</div>
					<Button
						type="submit"
						className="w-full"
						loading={submitting}
						disabled={useBackup ? code.length < 6 : code.length !== 6}
					>
						Verify
					</Button>
					<div className="text-center">
						<button
							type="button"
							className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
							onClick={() => {
								setUseBackup((b) => !b);
								setCode("");
							}}
						>
							{useBackup
								? "Use authenticator app code instead"
								: "Use a backup recovery code"}
						</button>
					</div>
				</form>
			)}

			{methods.includes("webauthn") && (
				<Button
					type="button"
					variant="outline"
					className="w-full"
					onClick={onUsePasskey}
					disabled={submitting}
				>
					<Fingerprint className="size-4" /> Use a passkey instead
				</Button>
			)}

			{error && (
				<p className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
					<AlertCircle className="size-4 shrink-0" />
					{error}
				</p>
			)}
		</div>
	);
}

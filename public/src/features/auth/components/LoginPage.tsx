import { useQuery } from "@tanstack/react-query";
import {
	AlertCircle,
	CheckCircle2,
	Eye,
	EyeOff,
	Fingerprint,
	LogIn,
	Ticket,
	UserPlus,
} from "lucide-react";
import * as React from "react";
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Button } from "public/src/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "public/src/components/ui/card";
import { Input } from "public/src/components/ui/input";
import { Label } from "public/src/components/ui/label";
import { PasswordStrengthMeter } from "public/src/components/ui/password-strength-meter";
import { errorMessage } from "public/src/config/api";
import { useLogin } from "../hooks/useLogin";
import { authService, type VerifiedInvite } from "../services/authService";
import { SecondFactorStep } from "./SecondFactorStep";

function SecretInput({
	id,
	name,
	value,
	onChange,
	autoComplete,
	enterKeyHint,
	minLength,
	hasError,
}: {
	id: string;
	name: string;
	value: string;
	onChange: (v: string) => void;
	autoComplete: string;
	enterKeyHint?: "next" | "done";
	minLength?: number;
	hasError?: boolean;
}) {
	const [show, setShow] = useState(false);
	return (
		<div className="relative">
			<Input
				id={id}
				name={name}
				type={show ? "text" : "password"}
				autoComplete={autoComplete}
				enterKeyHint={enterKeyHint}
				minLength={minLength}
				value={value}
				onChange={(e) => onChange(e.target.value)}
				aria-invalid={hasError}
				className="pr-10"
				required
			/>
			<button
				type="button"
				tabIndex={-1}
				onClick={() => setShow((s) => !s)}
				className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground transition-colors hover:text-foreground"
				aria-label={show ? "Hide password" : "Show password"}
			>
				{show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
			</button>
		</div>
	);
}

function InviteRegisterView({
	initialCode,
	submitting,
	discordSubmitting,
	error,
	onClearError,
	onRegister,
	onDiscordSignup,
	onBackToSignIn,
}: {
	initialCode: string;
	submitting: boolean;
	discordSubmitting: boolean;
	error: string | null;
	onClearError: () => void;
	onRegister: (input: {
		inviteCode: string;
		username: string;
		password: string;
		email?: string;
	}) => Promise<boolean>;
	onDiscordSignup: () => void;
	onBackToSignIn: () => void;
}) {
	const [inviteCode, setInviteCode] = useState(initialCode);
	const [verified, setVerified] = useState<VerifiedInvite | null>(null);
	const [verifying, setVerifying] = useState(false);
	const [verifyError, setVerifyError] = useState<string | null>(null);

	const [username, setUsername] = useState("");
	const [email, setEmail] = useState("");
	const [password, setPassword] = useState("");

	const verifyCode = React.useCallback(
		async (codeToVerify: string) => {
			const trimmed = codeToVerify.trim();
			if (!trimmed) return;
			setVerifying(true);
			setVerifyError(null);
			onClearError();
			try {
				const res = await authService.verifyInvite(trimmed);
				setVerified(res);
			} catch (err) {
				setVerifyError(errorMessage(err));
				setVerified(null);
			} finally {
				setVerifying(false);
			}
		},
		[onClearError],
	);

	// Auto-verify when opened via ?invite=CODE
	const autoCheckedRef = React.useRef(false);
	React.useEffect(() => {
		if (!autoCheckedRef.current && initialCode.trim()) {
			autoCheckedRef.current = true;
			void verifyCode(initialCode);
		}
	}, [initialCode, verifyCode]);

	if (!verified) {
		return (
			<div className="space-y-4">
				<form
					className="space-y-4"
					onSubmit={(e) => {
						e.preventDefault();
						void verifyCode(inviteCode);
					}}
				>
					<div className="space-y-1.5">
						<Label htmlFor="invite-code">Invite code</Label>
						<Input
							id="invite-code"
							name="invite-code"
							autoFocus
							spellCheck={false}
							autoCapitalize="none"
							autoCorrect="off"
							enterKeyHint="done"
							placeholder="fui_..."
							value={inviteCode}
							onChange={(e) => setInviteCode(e.target.value)}
							aria-invalid={!!verifyError}
							required
						/>
					</div>

					{verifyError && (
						<p className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
							<AlertCircle className="size-4 shrink-0" />
							{verifyError}
						</p>
					)}

					<Button
						type="submit"
						className="w-full"
						loading={verifying}
						disabled={!inviteCode.trim()}
					>
						<Ticket className="size-4" /> Verify invite code
					</Button>
				</form>

				<div className="text-center">
					<button
						type="button"
						className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
						onClick={onBackToSignIn}
					>
						Already have an account? Sign in
					</button>
				</div>
			</div>
		);
	}

	return (
		<div className="space-y-4">
			<div className="flex items-center justify-between gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-xs">
				<span className="flex items-center gap-1.5 font-medium text-foreground">
					<CheckCircle2 className="size-3.5 shrink-0 text-primary" />
					Invite verified
					{verified.role === "master" ? " (master)" : ""}
				</span>
				<button
					type="button"
					className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
					onClick={() => {
						setVerified(null);
						onClearError();
					}}
				>
					Change
				</button>
			</div>

			<form
				className="space-y-4"
				onSubmit={(e) => {
					e.preventDefault();
					void onRegister({
						inviteCode,
						username,
						password,
						email: email.trim() || undefined,
					});
				}}
			>
				<div className="space-y-1.5">
					<Label htmlFor="signup-username">Username</Label>
					<Input
						id="signup-username"
						name="username"
						autoFocus
						spellCheck={false}
						autoCapitalize="none"
						autoCorrect="off"
						autoComplete="username"
						enterKeyHint="next"
						value={username}
						onChange={(e) => setUsername(e.target.value)}
						aria-invalid={!!error}
						required
					/>
				</div>

				<div className="space-y-1.5">
					<Label htmlFor="signup-email">
						Email{" "}
						<span className="font-normal text-muted-foreground">
							(optional)
						</span>
					</Label>
					<Input
						id="signup-email"
						name="email"
						type="email"
						spellCheck={false}
						autoComplete="email"
						enterKeyHint="next"
						value={email}
						onChange={(e) => setEmail(e.target.value)}
					/>
				</div>

				<div className="space-y-1.5">
					<Label htmlFor="signup-password">Password</Label>
					<SecretInput
						id="signup-password"
						name="new-password"
						value={password}
						onChange={setPassword}
						autoComplete="new-password"
						enterKeyHint="done"
						minLength={12}
						hasError={!!error}
					/>
					<PasswordStrengthMeter password={password} />
					<p className="text-xs text-muted-foreground">
						Minimum 12 characters.
					</p>
				</div>

				{error && (
					<p className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
						<AlertCircle className="size-4 shrink-0" />
						{error}
					</p>
				)}

				<Button
					type="submit"
					className="w-full"
					loading={submitting}
					disabled={!username.trim() || password.length < 12}
				>
					Create account
				</Button>
			</form>

			{verified.discord_enabled && (
				<>
					<div className="relative">
						<div className="absolute inset-0 flex items-center">
							<span className="w-full border-t border-border" />
						</div>
						<div className="relative flex justify-center text-xs uppercase">
							<span className="bg-card px-2 text-muted-foreground">or</span>
						</div>
					</div>

					<Button
						type="button"
						variant="outline"
						className="w-full"
						loading={discordSubmitting}
						onClick={onDiscordSignup}
					>
						Create account with Discord
					</Button>
				</>
			)}

			<div className="text-center">
				<button
					type="button"
					className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
					onClick={onBackToSignIn}
				>
					Already have an account? Sign in
				</button>
			</div>
		</div>
	);
}

export function LoginPage() {
	const [params] = useSearchParams();
	const inviteParam = params.get("invite") ?? "";

	const {
		state,
		error,
		setError,
		login,
		verifyOtp,
		loginWithPasskey,
		loginWithDiscord,
		registerWithInvite,
		submitting,
	} = useLogin();
	const { data: authConfig } = useQuery({
		queryKey: ["auth", "config"],
		queryFn: authService.config,
		staleTime: 60_000,
	});
	const [mode, setMode] = useState<"signin" | "register">(
		inviteParam ? "register" : "signin",
	);
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");

	const showSecondFactor =
		state.step === "mfa_required" || state.step === "mfa_submitting";

	const isRegister = mode === "register" && !showSecondFactor;

	return (
		<div className="flex flex-1 items-center justify-center py-10">
			<Card className="w-full max-w-sm">
				<CardHeader className="text-center">
					<div className="mx-auto mb-2 flex size-12 items-center justify-center rounded-xl bg-brand-gradient shadow-lg shadow-primary/30">
						{isRegister ? (
							<UserPlus className="size-6 text-white" />
						) : (
							<LogIn className="size-6 text-white" />
						)}
					</div>
					<CardTitle id="signin-heading" className="text-xl">
						{isRegister ? "Create an account" : "Welcome back"}
					</CardTitle>
					<CardDescription id="signin-description">
						{showSecondFactor
							? "Confirm it's you to finish signing in"
							: isRegister
								? "Enter an invite code to create your account"
								: "Sign in to upload and manage your files"}
					</CardDescription>
				</CardHeader>
				<CardContent>
					{showSecondFactor ? (
						<SecondFactorStep
							methods={state.methods}
							submitting={state.step === "mfa_submitting"}
							error={error}
							onVerifyOtp={verifyOtp}
							onUsePasskey={loginWithPasskey}
						/>
					) : isRegister ? (
						<InviteRegisterView
							initialCode={inviteParam}
							submitting={submitting}
							discordSubmitting={state.step === "discord_submitting"}
							error={error}
							onClearError={() => setError(null)}
							onRegister={registerWithInvite}
							onDiscordSignup={() => void loginWithDiscord()}
							onBackToSignIn={() => {
								setError(null);
								setMode("signin");
							}}
						/>
					) : (
						<div className="space-y-4">
							<form
								className="space-y-4"
								onSubmit={(e) => {
									e.preventDefault();
									void login(username, password);
								}}
							>
								<div className="space-y-1.5">
									<Label htmlFor="username">Username or email</Label>
									<Input
										id="username"
										name="username"
										autoFocus
										spellCheck={false}
										autoCapitalize="none"
										autoCorrect="off"
										autoComplete="username webauthn"
										aria-describedby="signin-description"
										enterKeyHint="next"
										value={username}
										onChange={(e) => setUsername(e.target.value)}
										aria-invalid={!!error}
										required
									/>
								</div>
								<div className="space-y-1.5">
									<Label htmlFor="password">Password</Label>
									<SecretInput
										id="password"
										name="password"
										value={password}
										onChange={setPassword}
										autoComplete="current-password"
										enterKeyHint="done"
										hasError={!!error}
									/>
								</div>

								{error && (
									<p className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
										<AlertCircle className="size-4 shrink-0" />
										{error}
									</p>
								)}

								<Button type="submit" className="w-full" loading={submitting}>
									Sign in
								</Button>
							</form>

							<div className="relative">
								<div className="absolute inset-0 flex items-center">
									<span className="w-full border-t border-border" />
								</div>
								<div className="relative flex justify-center text-xs uppercase">
									<span className="bg-card px-2 text-muted-foreground">or</span>
								</div>
							</div>

							<div className="space-y-2">
								<Button
									type="button"
									variant="outline"
									className="w-full"
									loading={state.step === "passkey_submitting"}
									onClick={() => void loginWithPasskey()}
								>
									<Fingerprint className="size-4" /> Sign in with a passkey
								</Button>

								{authConfig?.discord_enabled && (
									<Button
										type="button"
										variant="outline"
										className="w-full"
										loading={state.step === "discord_submitting"}
										onClick={() => void loginWithDiscord()}
									>
										Sign in with Discord
									</Button>
								)}
							</div>

							<div className="pt-1 text-center">
								<button
									type="button"
									className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
									onClick={() => {
										setError(null);
										setMode("register");
									}}
								>
									Have an invite code? Create an account
								</button>
							</div>
						</div>
					)}
				</CardContent>
			</Card>
		</div>
	);
}

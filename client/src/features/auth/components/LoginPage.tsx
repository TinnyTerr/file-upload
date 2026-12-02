import { useQuery } from "@tanstack/react-query";
import { AlertCircle, Fingerprint, LogIn } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLogin } from "../hooks/useLogin";
import { authService } from "../services/authService";
import { SecondFactorStep } from "./SecondFactorStep";

export function LoginPage() {
	const {
		state,
		error,
		login,
		verifyOtp,
		loginWithPasskey,
		loginWithDiscord,
		submitting,
	} = useLogin();
	const { data: authConfig } = useQuery({
		queryKey: ["auth", "config"],
		queryFn: authService.config,
		staleTime: 60_000,
	});
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");

	const showSecondFactor =
		state.step === "mfa_required" || state.step === "mfa_submitting";

	return (
		<div className="flex flex-1 items-center justify-center py-10">
			<Card className="w-full max-w-sm">
				<CardHeader className="text-center">
					<div className="mx-auto mb-2 flex size-12 items-center justify-center rounded-xl bg-brand-gradient shadow-lg shadow-primary/30">
						<LogIn className="size-6 text-white" />
					</div>
					<CardTitle id="signin-heading" className="text-xl">
						Welcome back
					</CardTitle>
					<CardDescription id="signin-description">
						{showSecondFactor
							? "Confirm it's you to finish signing in"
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
									<Input
										id="password"
										name="password"
										type="password"
										autoComplete="current-password"
										enterKeyHint="done"
										value={password}
										onChange={(e) => setPassword(e.target.value)}
										aria-invalid={!!error}
										required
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
						</div>
					)}
				</CardContent>
			</Card>
		</div>
	);
}

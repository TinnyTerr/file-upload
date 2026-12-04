import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Fingerprint,
	KeyRound,
	Link2,
	ShieldCheck,
	Smartphone,
	Trash2,
	Unlink,
} from "lucide-react";
import * as React from "react";
import { useState } from "react";
import { toast } from "sonner";
import {
	ErrorMsg,
	PasswordInput,
	SubModal,
} from "public/src/components/layout/SettingsModal";
import { Button } from "public/src/components/ui/button";
import { CopyButton } from "public/src/components/ui/copy-button";
import { Input } from "public/src/components/ui/input";
import { Label } from "public/src/components/ui/label";
import { QRCode } from "public/src/components/ui/qr-code";
import { Tooltip } from "public/src/components/ui/tooltip";
import { errorMessage } from "public/src/config/api";
import { ME_QUERY_KEY } from "public/src/features/auth/hooks/auth";
import { formatDate } from "public/src/lib/time";
import { usePasskeyEnrollment } from "../hooks/usePasskeyEnrollment";
import { useTotpEnrollment } from "../hooks/useTotpEnrollment";
import { type MfaCredential, mfaService } from "../services/mfaService";

const MFA_KEY = ["account", "mfa"];
const MFA_OVERVIEW_KEY = ["account", "mfa", "overview"];

function TotpSetupModal({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (v: boolean) => void;
}) {
	const qc = useQueryClient();
	const { state, error, start, confirm, reset } = useTotpEnrollment(() => {
		qc.invalidateQueries({ queryKey: MFA_KEY });
		toast.success("Authenticator app added");
	});

	// biome-ignore lint/correctness/useExhaustiveDependencies: deliberately keyed on `open` alone -- this runs the close transition. reset() is re-created every render, so adding it loops.
	React.useEffect(() => {
		if (!open) reset();
	}, [open]);

	React.useEffect(() => {
		if (state.step === "done" && state.backupCodes.length === 0) {
			onOpenChange(false);
		}
	}, [state, onOpenChange]);

	return (
		<SubModal
			open={open}
			onOpenChange={onOpenChange}
			title={
				state.step === "done"
					? "Save your recovery codes"
					: "Set up authenticator app"
			}
		>
			{state.step === "done" && state.backupCodes.length > 0 && (
				<div className="space-y-4">
					<p className="text-sm text-muted-foreground">
						Store these backup codes in a safe place. Each code can be used once
						if you lose access to your authenticator app.
					</p>
					<div className="grid grid-cols-2 gap-1.5 rounded-lg border border-border bg-secondary/30 p-3 font-mono text-xs text-foreground">
						{state.backupCodes.map((c) => (
							<span key={c} className="truncate">
								{c}
							</span>
						))}
					</div>
					<div className="flex items-center justify-between gap-2">
						<CopyButton
							value={state.backupCodes.join("\n")}
							label="Copy codes"
							variant="outline"
						/>
						<Button type="button" onClick={() => onOpenChange(false)}>
							Done
						</Button>
					</div>
				</div>
			)}
			{(state.step === "secret-issued" || state.step === "confirming") && (
				<TotpSetupForm
					otpauthUrl={state.otpauthUrl}
					secret={state.secret}
					confirming={state.step === "confirming"}
					error={error}
					onConfirm={confirm}
					onOpenChange={onOpenChange}
				/>
			)}
			{state.step === "idle" && (
				<ReauthForm
					description="Confirm your password to add an authenticator app."
					error={error}
					onSubmit={start}
					onOpenChange={onOpenChange}
				/>
			)}
		</SubModal>
	);
}

function ReauthForm({
	description,
	error,
	onSubmit,
	onOpenChange,
}: {
	description: string;
	error: string | null;
	onSubmit: (currentPassword: string) => Promise<void>;
	onOpenChange: (v: boolean) => void;
}) {
	const [pw, setPw] = useState("");
	const [submitting, setSubmitting] = useState(false);

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		setSubmitting(true);
		try {
			await onSubmit(pw);
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<form onSubmit={handleSubmit} className="space-y-4">
			<p className="text-sm text-muted-foreground">{description}</p>
			<div className="space-y-1.5">
				<Label htmlFor="mfa-reauth-password">Current password</Label>
				<PasswordInput
					id="mfa-reauth-password"
					value={pw}
					onChange={(e) => setPw(e.target.value)}
					autoComplete="current-password"
					autoFocus
					required
				/>
			</div>
			{error && <ErrorMsg message={error} />}
			<div className="flex justify-end gap-2">
				<Button
					type="button"
					variant="ghost"
					onClick={() => onOpenChange(false)}
				>
					Cancel
				</Button>
				<Button type="submit" loading={submitting} disabled={!pw}>
					Continue
				</Button>
			</div>
		</form>
	);
}

function TotpSetupForm({
	otpauthUrl,
	secret,
	confirming,
	error,
	onConfirm,
	onOpenChange,
}: {
	otpauthUrl: string;
	secret: string;
	confirming: boolean;
	error: string | null;
	onConfirm: (code: string) => void;
	onOpenChange: (v: boolean) => void;
}) {
	const [code, setCode] = useState("");

	const handleSubmit = (e: React.FormEvent) => {
		e.preventDefault();
		void onConfirm(code);
	};

	return (
		<form onSubmit={handleSubmit} className="space-y-4">
			<p className="text-sm text-muted-foreground">
				Scan this QR code with your authenticator app, then enter the 6-digit
				code it shows.
			</p>
			<div className="flex justify-center">
				<QRCode value={otpauthUrl} size={180} />
			</div>
			{secret && (
				<p className="break-all rounded-md bg-secondary/40 px-3 py-2 text-center font-mono text-xs text-muted-foreground">
					{secret}
				</p>
			)}
			<div className="space-y-1.5">
				<Label htmlFor="totp-confirm-code">6-digit code</Label>
				<Input
					id="totp-confirm-code"
					value={code}
					onChange={(e) =>
						setCode(e.target.value.replace(/\D/g, "").slice(0, 6))
					}
					inputMode="numeric"
					autoComplete="one-time-code"
					placeholder="123456"
					required
				/>
			</div>
			{error && <ErrorMsg message={error} />}
			<div className="flex justify-end gap-2">
				<Button
					type="button"
					variant="ghost"
					onClick={() => onOpenChange(false)}
				>
					Cancel
				</Button>
				<Button type="submit" loading={confirming} disabled={code.length !== 6}>
					Confirm
				</Button>
			</div>
		</form>
	);
}

function PasskeyAddModal({
	open,
	hasPassword,
	onOpenChange,
}: {
	open: boolean;
	hasPassword: boolean;
	onOpenChange: (v: boolean) => void;
}) {
	const qc = useQueryClient();
	const { register, submitting, error } = usePasskeyEnrollment(() => {
		qc.invalidateQueries({ queryKey: MFA_KEY });
		toast.success("Passkey added");
		onOpenChange(false);
	});

	return (
		<SubModal open={open} onOpenChange={onOpenChange} title="Add a passkey">
			<PasskeyAddForm
				hasPassword={hasPassword}
				submitting={submitting}
				error={error}
				onRegister={register}
				onOpenChange={onOpenChange}
			/>
		</SubModal>
	);
}

function PasskeyAddForm({
	hasPassword,
	submitting,
	error,
	onRegister,
	onOpenChange,
}: {
	hasPassword: boolean;
	submitting: boolean;
	error: string | null;
	onRegister: (currentPassword?: string, label?: string) => void;
	onOpenChange: (v: boolean) => void;
}) {
	const [label, setLabel] = useState("");
	const [pw, setPw] = useState("");

	const handleSubmit = (e: React.FormEvent) => {
		e.preventDefault();
		void onRegister(hasPassword ? pw : undefined, label || undefined);
	};

	return (
		<form onSubmit={handleSubmit} className="space-y-4">
			<p className="text-sm text-muted-foreground">
				Your browser will prompt you to use a fingerprint, face scan, security
				key, or device PIN.
			</p>
			{hasPassword && (
				<div className="space-y-1.5">
					<Label htmlFor="passkey-reauth-password">Current password</Label>
					<PasswordInput
						id="passkey-reauth-password"
						value={pw}
						onChange={(e) => setPw(e.target.value)}
						autoComplete="current-password"
						required
					/>
				</div>
			)}
			<div className="space-y-1.5">
				<Label htmlFor="passkey-label">Label (optional)</Label>
				<Input
					id="passkey-label"
					value={label}
					onChange={(e) => setLabel(e.target.value)}
					placeholder="Laptop"
				/>
			</div>
			{error && <ErrorMsg message={error} />}
			<div className="flex justify-end gap-2">
				<Button
					type="button"
					variant="ghost"
					onClick={() => onOpenChange(false)}
				>
					Cancel
				</Button>
				<Button
					type="submit"
					loading={submitting}
					disabled={hasPassword && !pw}
				>
					Continue
				</Button>
			</div>
		</form>
	);
}

function RemoveCredentialModal({
	credential,
	hasPassword,
	onOpenChange,
}: {
	credential: MfaCredential | null;
	hasPassword: boolean;
	onOpenChange: (v: boolean) => void;
}) {
	const qc = useQueryClient();
	const [pw, setPw] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);

	const close = () => {
		onOpenChange(false);
		setPw("");
		setError(null);
	};

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!credential) return;
		setSubmitting(true);
		setError(null);
		try {
			await mfaService.remove(credential.id, hasPassword ? pw : undefined);
			toast.success("Removed");
			qc.invalidateQueries({ queryKey: MFA_KEY });
			close();
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<SubModal
			open={!!credential}
			onOpenChange={(o) => !o && close()}
			title="Remove credential"
		>
			<form onSubmit={handleSubmit} className="space-y-4">
				<p className="text-sm text-muted-foreground">
					{hasPassword
						? "Enter your password to remove this credential."
						: `Remove ${credential?.label || "this credential"} from your account?`}
				</p>
				{hasPassword && (
					<div className="space-y-1.5">
						<Label htmlFor="remove-cred-pw">Current password</Label>
						<PasswordInput
							id="remove-cred-pw"
							value={pw}
							onChange={(e) => setPw(e.target.value)}
							autoComplete="current-password"
							required
						/>
					</div>
				)}
				{error && <ErrorMsg message={error} />}
				<div className="flex justify-end gap-2">
					<Button type="button" variant="ghost" onClick={close}>
						Cancel
					</Button>
					<Button
						type="submit"
						loading={submitting}
						disabled={hasPassword && !pw}
						className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
					>
						Remove
					</Button>
				</div>
			</form>
		</SubModal>
	);
}

export function SecurityTab() {
	const qc = useQueryClient();
	const { data: overview, isLoading } = useQuery({
		queryKey: MFA_OVERVIEW_KEY,
		queryFn: mfaService.overview,
	});
	const [setupOpen, setSetupOpen] = useState(false);
	const [passkeyOpen, setPasskeyOpen] = useState(false);
	const [removeTarget, setRemoveTarget] = useState<MfaCredential | null>(null);
	const [oauthBusy, setOauthBusy] = useState(false);

	const credentials = overview?.credentials ?? [];
	const hasPassword = overview?.has_password ?? true;
	const discordEnabled = overview?.discord_enabled ?? false;
	const connectedAccounts = overview?.connected_accounts ?? [];
	const discordAccount = connectedAccounts.find(
		(c) => c.provider_id === "discord",
	);

	const totp = credentials.filter((c) => c.kind === "totp");
	const passkeys = credentials.filter((c) => c.kind === "webauthn");

	const handleLinkDiscord = async () => {
		setOauthBusy(true);
		try {
			await mfaService.linkDiscord(window.location.pathname);
		} catch (err) {
			toast.error("Couldn't connect Discord", {
				description: errorMessage(err),
			});
			setOauthBusy(false);
		}
	};

	const handleUnlinkDiscord = async (accountId: string) => {
		setOauthBusy(true);
		try {
			await mfaService.unlinkDiscord(accountId);
			toast.success("Discord disconnected");
			await qc.invalidateQueries({ queryKey: MFA_KEY });
			await qc.invalidateQueries({ queryKey: ME_QUERY_KEY });
		} catch (err) {
			toast.error("Couldn't disconnect Discord", {
				description: errorMessage(err),
			});
		} finally {
			setOauthBusy(false);
		}
	};

	return (
		<div className="space-y-6">
			<div className="space-y-4">
				<div>
					<div className="mb-1 flex items-center gap-2">
						<ShieldCheck className="size-4 text-primary" />
						<h2 className="text-sm font-semibold text-foreground">
							Two-factor authentication
						</h2>
					</div>
					<p className="text-xs text-muted-foreground">
						Add an authenticator app or passkey to secure your login.
					</p>
				</div>

				<div className="space-y-2">
					<div className="flex items-center justify-between gap-3">
						<p className="text-sm font-medium text-foreground">
							Authenticator app
						</p>
						{hasPassword ? (
							<Button
								variant="outline"
								size="sm"
								disabled={totp.length > 0}
								onClick={() => setSetupOpen(true)}
							>
								<Smartphone className="size-3.5" />{" "}
								{totp.length > 0 ? "Enrolled" : "Add"}
							</Button>
						) : (
							<Tooltip content="Set a password in the Account tab first to enroll an authenticator app">
								<span>
									<Button variant="outline" size="sm" disabled>
										<Smartphone className="size-3.5" /> Add
									</Button>
								</span>
							</Tooltip>
						)}
					</div>

					{isLoading ? (
						<div className="h-12 w-full animate-pulse rounded-lg bg-secondary/40" />
					) : totp.length === 0 ? (
						<p className="text-sm text-muted-foreground">
							{hasPassword
								? "No authenticator app enrolled."
								: "Set a password in Account settings to use an authenticator app."}
						</p>
					) : (
						<div className="space-y-2">
							{totp.map((c) => (
								<div
									key={c.id}
									className="flex items-center gap-3 rounded-lg border border-border bg-card/30 px-3 py-2.5"
								>
									<KeyRound className="size-4 shrink-0 text-muted-foreground" />
									<div className="min-w-0 flex-1">
										<p className="text-sm font-medium">
											{c.label || "Authenticator app"}
										</p>
										<p className="text-xs text-muted-foreground">
											Added {formatDate(c.created_at)}
										</p>
									</div>
									<Button
										variant="ghost"
										size="icon"
										className="shrink-0 text-destructive"
										aria-label={`Remove ${c.label || "authenticator app"}`}
										onClick={() => setRemoveTarget(c)}
									>
										<Trash2 className="size-4" />
									</Button>
								</div>
							))}
						</div>
					)}
				</div>

				<div className="space-y-2">
					<div className="flex items-center justify-between gap-3">
						<p className="text-sm font-medium text-foreground">Passkeys</p>
						<Button
							variant="outline"
							size="sm"
							onClick={() => setPasskeyOpen(true)}
						>
							<Fingerprint className="size-3.5" /> Add
						</Button>
					</div>

					{isLoading ? (
						<div className="h-12 w-full animate-pulse rounded-lg bg-secondary/40" />
					) : passkeys.length === 0 ? (
						<p className="text-sm text-muted-foreground">
							No passkeys enrolled.
						</p>
					) : (
						<div className="space-y-2">
							{passkeys.map((c) => (
								<div
									key={c.id}
									className="flex items-center gap-3 rounded-lg border border-border bg-card/30 px-3 py-2.5"
								>
									<Fingerprint className="size-4 shrink-0 text-muted-foreground" />
									<div className="min-w-0 flex-1">
										<p className="text-sm font-medium">
											{c.label || "Passkey"}
										</p>
										<p className="text-xs text-muted-foreground">
											Added {formatDate(c.created_at)}
										</p>
									</div>
									<Button
										variant="ghost"
										size="icon"
										className="shrink-0 text-destructive"
										aria-label={`Remove ${c.label || "passkey"}`}
										onClick={() => setRemoveTarget(c)}
									>
										<Trash2 className="size-4" />
									</Button>
								</div>
							))}
						</div>
					)}
				</div>
			</div>

			{(discordEnabled || connectedAccounts.length > 0) && (
				<div className="space-y-2 border-t border-border/60 pt-4">
					<div>
						<div className="mb-1 flex items-center gap-2">
							<Link2 className="size-4 text-primary" />
							<h2 className="text-sm font-semibold text-foreground">
								Connected accounts
							</h2>
						</div>
						<p className="text-xs text-muted-foreground">
							Link external OAuth providers for single sign-on.
						</p>
					</div>

					<div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-card/30 px-3 py-2.5">
						<div className="min-w-0">
							<p className="text-sm font-medium text-foreground">Discord</p>
							<p className="text-xs text-muted-foreground">
								{discordAccount
									? `Connected (${discordAccount.account_id}) · ${formatDate(discordAccount.created_at)}`
									: "Not connected"}
							</p>
						</div>
						{discordAccount ? (
							!hasPassword && connectedAccounts.length <= 1 ? (
								<Tooltip content="Set a password in Account settings before disconnecting your only sign-in method">
									<span>
										<Button variant="outline" size="sm" disabled>
											<Unlink className="size-3.5" /> Disconnect
										</Button>
									</span>
								</Tooltip>
							) : (
								<Button
									variant="outline"
									size="sm"
									className="text-destructive hover:text-destructive"
									loading={oauthBusy}
									onClick={() => void handleUnlinkDiscord(discordAccount.id)}
								>
									<Unlink className="size-3.5" /> Disconnect
								</Button>
							)
						) : (
							<Button
								variant="outline"
								size="sm"
								loading={oauthBusy}
								onClick={() => void handleLinkDiscord()}
							>
								<Link2 className="size-3.5" /> Connect
							</Button>
						)}
					</div>
				</div>
			)}

			<TotpSetupModal open={setupOpen} onOpenChange={setSetupOpen} />
			<PasskeyAddModal
				open={passkeyOpen}
				hasPassword={hasPassword}
				onOpenChange={setPasskeyOpen}
			/>
			<RemoveCredentialModal
				credential={removeTarget}
				hasPassword={hasPassword}
				onOpenChange={(o) => !o && setRemoveTarget(null)}
			/>
		</div>
	);
}

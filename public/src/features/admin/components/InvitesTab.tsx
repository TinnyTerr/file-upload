import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link2, Plus, Search, Ticket, Trash2 } from "lucide-react";
import type * as React from "react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Badge } from "public/src/components/ui/badge";
import { Button } from "public/src/components/ui/button";
import { CopyButton } from "public/src/components/ui/copy-button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "public/src/components/ui/dialog";
import { EmptyState } from "public/src/components/ui/empty-state";
import { Input } from "public/src/components/ui/input";
import { Label } from "public/src/components/ui/label";
import { ListRow } from "public/src/components/ui/list-row";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "public/src/components/ui/select";
import { Skeleton } from "public/src/components/ui/skeleton";
import { Switch } from "public/src/components/ui/switch";
import { Tooltip } from "public/src/components/ui/tooltip";
import { errorMessage } from "public/src/config/api";
import { formatBytes } from "public/src/lib/bytes";
import { formatDate } from "public/src/lib/time";
import { useDialogs } from "public/src/providers/DialogProvider";
import { adminService } from "../services/adminService";
import type { AdminInvite } from "../types";

const INVITES_KEY = ["admin", "invites"] as const;
const GIB = 1024 * 1024 * 1024;

function inviteStatus(inv: AdminInvite): {
	label: string;
	variant: "accent" | "secondary" | "warning";
} {
	if (!inv.active) {
		return { label: "used", variant: "secondary" };
	}
	if (inv.expires_at && new Date(inv.expires_at).getTime() <= Date.now()) {
		return { label: "expired", variant: "warning" };
	}
	if (inv.max_uses !== null && inv.use_count >= inv.max_uses) {
		return { label: "exhausted", variant: "secondary" };
	}
	return { label: "active", variant: "accent" };
}

function CreateInviteDialog({
	open,
	onClose,
}: {
	open: boolean;
	onClose: () => void;
}) {
	const qc = useQueryClient();
	const [label, setLabel] = useState("");
	const [role, setRole] = useState("user");
	const [canUpload, setCanUpload] = useState(true);
	const [unlimited, setUnlimited] = useState(false);
	const [maxUses, setMaxUses] = useState("1");
	const [expiryPreset, setExpiryPreset] = useState("7d");
	const [quotaGib, setQuotaGib] = useState("");

	const create = useMutation({
		mutationFn: () => {
			let expires_at: string | null = null;
			const now = Date.now();
			if (expiryPreset === "24h") {
				expires_at = new Date(now + 24 * 3600_000).toISOString();
			} else if (expiryPreset === "7d") {
				expires_at = new Date(now + 7 * 86400_000).toISOString();
			} else if (expiryPreset === "30d") {
				expires_at = new Date(now + 30 * 86400_000).toISOString();
			}
			const parsedQuota = Number(quotaGib);
			const quota_bytes =
				quotaGib.trim() && Number.isFinite(parsedQuota) && parsedQuota > 0
					? Math.round(parsedQuota * GIB)
					: null;
			const parsedUses = Number(maxUses);
			return adminService.createInvite({
				label: label.trim() || null,
				role,
				can_upload: canUpload,
				max_uses: unlimited ? null : Math.max(1, Math.floor(parsedUses || 1)),
				expires_at,
				quota_bytes,
			});
		},
		onSuccess: () => {
			toast.success("Invite code created");
			qc.invalidateQueries({ queryKey: INVITES_KEY });
			onClose();
		},
		onError: (err) => {
			toast.error("Couldn't create invite", { description: errorMessage(err) });
		},
	});

	const onSubmit = (e: React.FormEvent) => {
		e.preventDefault();
		create.mutate();
	};

	return (
		<Dialog open={open} onOpenChange={(o) => !o && onClose()}>
			<DialogContent className="max-w-md" data-sentry-mask>
				<DialogHeader>
					<DialogTitle>New invite code</DialogTitle>
					<DialogDescription>
						Anyone holding an active invite code can register an account via
						password or Discord OAuth.
					</DialogDescription>
				</DialogHeader>

				<form id="invite-form" onSubmit={onSubmit} className="space-y-3">
					<div className="space-y-1.5">
						<Label htmlFor="inv-label">
							Label{" "}
							<span className="font-normal text-muted-foreground">
								(optional)
							</span>
						</Label>
						<Input
							id="inv-label"
							placeholder="e.g. Friends group"
							value={label}
							onChange={(e) => setLabel(e.target.value)}
						/>
					</div>

					<div className="grid grid-cols-2 gap-3">
						<div className="space-y-1.5">
							<Label>Role</Label>
							<Select value={role} onValueChange={setRole}>
								<SelectTrigger>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="user">User</SelectItem>
									<SelectItem value="master">Master</SelectItem>
								</SelectContent>
							</Select>
						</div>

						<div className="space-y-1.5">
							<Label>Expires</Label>
							<Select value={expiryPreset} onValueChange={setExpiryPreset}>
								<SelectTrigger>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="24h">24 hours</SelectItem>
									<SelectItem value="7d">7 days</SelectItem>
									<SelectItem value="30d">30 days</SelectItem>
									<SelectItem value="never">Never</SelectItem>
								</SelectContent>
							</Select>
						</div>
					</div>

					<div className="grid grid-cols-2 gap-3">
						<div className="space-y-1.5">
							<Label htmlFor="inv-uses">Max uses</Label>
							<Input
								id="inv-uses"
								type="number"
								min={1}
								disabled={unlimited}
								value={unlimited ? "" : maxUses}
								placeholder={unlimited ? "Unlimited" : "1"}
								onChange={(e) => setMaxUses(e.target.value)}
							/>
						</div>

						<div className="space-y-1.5">
							<Label htmlFor="inv-quota">
								Quota (GiB){" "}
								<span className="font-normal text-muted-foreground">
									(optional)
								</span>
							</Label>
							<Input
								id="inv-quota"
								type="number"
								min={1}
								step="any"
								placeholder="Default (100)"
								value={quotaGib}
								onChange={(e) => setQuotaGib(e.target.value)}
							/>
						</div>
					</div>

					<div className="flex items-center justify-between pt-1">
						<Label htmlFor="inv-unlimited">Unlimited uses</Label>
						<Switch
							id="inv-unlimited"
							checked={unlimited}
							onCheckedChange={setUnlimited}
						/>
					</div>

					{role !== "master" && (
						<div className="flex items-center justify-between">
							<Label htmlFor="inv-upload">Can upload files</Label>
							<Switch
								id="inv-upload"
								checked={canUpload}
								onCheckedChange={setCanUpload}
							/>
						</div>
					)}
				</form>

				<DialogFooter>
					<Button type="button" variant="ghost" onClick={onClose}>
						Cancel
					</Button>
					<Button type="submit" form="invite-form" loading={create.isPending}>
						Create invite
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

export function InvitesTab() {
	const qc = useQueryClient();
	const { confirm } = useDialogs();
	const [filter, setFilter] = useState("");
	const [createOpen, setCreateOpen] = useState(false);

	const list = useQuery({
		queryKey: INVITES_KEY,
		queryFn: adminService.invites,
	});

	const remove = useMutation({
		mutationFn: (id: number) => adminService.deleteInvite(id),
		onSuccess: () => {
			toast.success("Invite deleted");
			qc.invalidateQueries({ queryKey: INVITES_KEY });
		},
		onError: (err) => {
			toast.error("Couldn't delete invite", { description: errorMessage(err) });
		},
	});

	const filtered = useMemo(() => {
		const q = filter.trim().toLowerCase();
		if (!q) return list.data ?? [];
		return (list.data ?? []).filter(
			(inv) =>
				(inv.label?.toLowerCase().includes(q) ?? false) ||
				(inv.code?.toLowerCase().includes(q) ?? false) ||
				inv.role.includes(q),
		);
	}, [list.data, filter]);

	const onDelete = async (inv: AdminInvite) => {
		const ok = await confirm({
			title: `Delete invite${inv.label ? ` "${inv.label}"` : ""}?`,
			description: "This invite code will immediately stop working.",
			confirmText: "Delete",
			destructive: true,
		});
		if (ok) remove.mutate(inv.id);
	};

	return (
		<div className="space-y-4" data-sentry-mask>
			<div className="flex items-center gap-2">
				<div className="relative flex-1">
					<Search className="absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
					<Input
						className="pl-8"
						placeholder="Filter by label, code or role…"
						value={filter}
						onChange={(e) => setFilter(e.target.value)}
					/>
				</div>
				<Button onClick={() => setCreateOpen(true)}>
					<Plus /> New invite
				</Button>
			</div>

			{list.isLoading ? (
				<div className="space-y-2">
					<Skeleton className="h-20 w-full" />
					<Skeleton className="h-20 w-full" />
				</div>
			) : filtered.length === 0 ? (
				<EmptyState
					icon={Ticket}
					title="No invite codes"
					description="Create an invite code to let someone register an account."
				/>
			) : (
				<div className="space-y-2">
					{filtered.map((inv) => {
						const status = inviteStatus(inv);
						const signupUrl = inv.code
							? `${window.location.origin}/login?invite=${encodeURIComponent(inv.code)}`
							: null;
						return (
							<ListRow
								key={inv.id}
								leading={
									<div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-secondary/50">
										<Ticket className="size-4 text-primary" />
									</div>
								}
								trailing={
									<>
										{inv.code && (
											<CopyButton
												value={inv.code}
												tooltip="Copy invite code"
												aria-label="Copy invite code"
											/>
										)}
										{signupUrl && (
											<CopyButton
												value={signupUrl}
												tooltip="Copy signup link"
												aria-label="Copy signup link"
											>
												<Link2 className="size-3.5" />
											</CopyButton>
										)}
										<Tooltip content="Delete">
											<Button
												variant="ghost"
												size="icon"
												className="text-destructive"
												aria-label="Delete invite"
												loading={remove.isPending}
												onClick={() => void onDelete(inv)}
											>
												<Trash2 />
											</Button>
										</Tooltip>
									</>
								}
							>
								<div className="flex flex-wrap items-center gap-2">
									<span className="truncate font-mono text-sm font-medium">
										{inv.label || inv.code || `Invite #${inv.id}`}
									</span>
									<Badge variant={status.variant}>{status.label}</Badge>
									<Badge
										variant={inv.role === "master" ? "accent" : "secondary"}
									>
										{inv.role}
									</Badge>
									{!inv.can_upload && inv.role !== "master" && (
										<Badge variant="secondary">read-only</Badge>
									)}
								</div>
								<p className="text-xs text-muted-foreground">
									{inv.label && inv.code ? `${inv.code} · ` : ""}
									{inv.use_count}/{inv.max_uses ?? "∞"} uses
									{inv.quota_bytes !== null
										? ` · ${formatBytes(inv.quota_bytes)} quota`
										: ""}
									{" · created "}
									{formatDate(inv.created_at)}
									{inv.expires_at
										? ` · expires ${formatDate(inv.expires_at)}`
										: ""}
								</p>
							</ListRow>
						);
					})}
				</div>
			)}

			{createOpen && (
				<CreateInviteDialog
					open={createOpen}
					onClose={() => setCreateOpen(false)}
				/>
			)}
		</div>
	);
}

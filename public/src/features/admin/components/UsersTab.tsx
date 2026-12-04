import { useQueryClient } from "@tanstack/react-query";
import {
	Pencil,
	Search,
	Shield,
	Trash2,
	UserCheck,
	UserPlus,
	Users,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { Badge } from "public/src/components/ui/badge";
import { Button } from "public/src/components/ui/button";
import { EmptyState } from "public/src/components/ui/empty-state";
import { Input } from "public/src/components/ui/input";
import { ListRow } from "public/src/components/ui/list-row";
import { Progress } from "public/src/components/ui/progress";
import { Skeleton } from "public/src/components/ui/skeleton";
import { Tooltip } from "public/src/components/ui/tooltip";
import { UserAvatar } from "public/src/components/ui/user-avatar";
import { PERMISSION_FLAGS } from "public/src/config/permissions";
import { useAuth } from "public/src/features/auth/hooks/auth";
import { authClient } from "public/src/lib/authClient";
import { formatBytes, percent } from "public/src/lib/bytes";
import { present } from "public/src/lib/present";
import { formatDate } from "public/src/lib/time";
import { useDialogs } from "public/src/providers/DialogProvider";
import { useStorageDetails } from "../hooks/useAdminDashboard";
import { useAdminUsers } from "../hooks/useAdminUsers";
import type { AdminUser } from "../types";
import { PermissionsDialog } from "./PermissionsDialog";
import { UserFormDialog } from "./UserFormDialog";

export function UsersTab() {
	const { list, remove } = useAdminUsers();
	const { data: storage } = useStorageDetails();
	const { confirm } = useDialogs();
	const { user: me } = useAuth();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [impersonatingId, setImpersonatingId] = useState<number | null>(null);
	const [filter, setFilter] = useState("");
	const [formOpen, setFormOpen] = useState(false);
	const [editing, setEditing] = useState<AdminUser | null>(null);
	const [permsFor, setPermsFor] = useState<AdminUser | null>(null);

	const usageById = useMemo(() => {
		const m = new Map<number, { used: number; quota: number | null }>();
		for (const u of storage?.users ?? []) {
			m.set(u.id, { used: u.used_bytes, quota: u.quota_bytes });
		}
		return m;
	}, [storage]);

	const filtered = useMemo(() => {
		const q = filter.trim().toLowerCase();
		if (!q) return list.data ?? [];
		return (list.data ?? []).filter(
			(u) =>
				u.username.toLowerCase().includes(q) ||
				(u.email?.toLowerCase().includes(q) ?? false) ||
				u.role.includes(q) ||
				String(u.id) === q,
		);
	}, [list.data, filter]);

	const onDelete = async (u: AdminUser) => {
		const ok = await confirm({
			title: `Delete ${u.username}?`,
			description: "All of their files, links and keys will be removed.",
			confirmText: "Delete",
			destructive: true,
		});
		if (ok) remove.mutate(u.id);
	};

	const grantedCount = (u: AdminUser) =>
		u.permissions
			? PERMISSION_FLAGS.filter((f) => present(u.permissions)[f]).length
			: 0;

	return (
		<div className="space-y-4" data-sentry-mask>
			<div className="flex items-center gap-2">
				<div className="relative flex-1">
					<Search className="absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
					<Input
						className="pl-8"
						placeholder="Filter by username, role or id…"
						value={filter}
						onChange={(e) => setFilter(e.target.value)}
					/>
				</div>
				<Button
					onClick={() => {
						setEditing(null);
						setFormOpen(true);
					}}
				>
					<UserPlus /> New user
				</Button>
			</div>

			{list.isLoading ? (
				<div className="space-y-2">
					<Skeleton className="h-20 w-full" />
					<Skeleton className="h-20 w-full" />
				</div>
			) : filtered.length === 0 ? (
				<EmptyState
					icon={Users}
					title="No users"
					description="Create the first additional account."
				/>
			) : (
				<div className="space-y-2">
					{filtered.map((u) => {
						const usage = usageById.get(u.id);
						const pct = usage?.quota ? percent(usage.used, usage.quota) : 0;
						return (
							<ListRow
								key={u.id}
								leading={
									<UserAvatar
										userId={u.id}
										username={u.username}
										hasAvatar={u.has_avatar}
										size="md"
									/>
								}
								trailing={
									<>
										<div className="hidden w-44 sm:block">
											{usage && (
												<>
													<Progress value={pct} className="h-1.5" />
													<p className="mt-1 text-xs text-muted-foreground">
														{formatBytes(usage.used)}
														{usage.quota
															? ` / ${formatBytes(usage.quota)}`
															: ""}
													</p>
												</>
											)}
										</div>
										<Tooltip
											content={
												u.id === me?.id
													? "You can't impersonate yourself"
													: "Impersonate"
											}
										>
											<span>
												<Button
													variant="ghost"
													size="icon"
													aria-label={`Impersonate ${u.username}`}
													disabled={u.id === me?.id}
													loading={impersonatingId === u.id}
													onClick={async () => {
														setImpersonatingId(u.id);
														try {
															const res =
																await authClient.admin.impersonateUser({
																	userId: String(u.id),
																});
															if (res.error) {
																toast.error(
																	res.error.message || "Impersonation failed",
																);
																return;
															}
															await queryClient.invalidateQueries();
															toast.success(`Now impersonating ${u.username}`);
															navigate("/");
														} catch (err) {
															toast.error(
																err instanceof Error
																	? err.message
																	: "Impersonation failed",
															);
														} finally {
															setImpersonatingId(null);
														}
													}}
												>
													<UserCheck />
												</Button>
											</span>
										</Tooltip>
										<Tooltip content="Edit">
											<Button
												variant="ghost"
												size="icon"
												aria-label={`Edit ${u.username}`}
												onClick={() => {
													setEditing(u);
													setFormOpen(true);
												}}
											>
												<Pencil />
											</Button>
										</Tooltip>
										<Tooltip content="Permissions">
											<Button
												variant="ghost"
												size="icon"
												aria-label={`Permissions for ${u.username}`}
												onClick={() => setPermsFor(u)}
											>
												<Shield />
											</Button>
										</Tooltip>
										<Tooltip
											content={
												u.id === me?.id ? "You can't delete yourself" : "Delete"
											}
										>
											<span>
												<Button
													variant="ghost"
													size="icon"
													className="text-destructive"
													aria-label={`Delete ${u.username}`}
													disabled={u.id === me?.id}
													loading={remove.isPending}
													onClick={() => onDelete(u)}
												>
													<Trash2 />
												</Button>
											</span>
										</Tooltip>
									</>
								}
							>
								<div className="flex flex-wrap items-center gap-2">
									<span className="truncate text-sm font-medium">
										{u.username}
									</span>
									<Badge variant={u.role === "master" ? "accent" : "secondary"}>
										{u.role}
									</Badge>
									{u.oauth_providers?.map((p) => (
										<Badge key={p} variant="secondary">
											{p}
										</Badge>
									))}
									{u.must_change_credentials && (
										<Badge variant="warning">setup</Badge>
									)}
									{(u.mfa_required || u.role === "master") && (
										<Tooltip
											content={
												u.mfa_enrolled
													? "MFA required and enrolled"
													: "MFA required, not yet enrolled"
											}
										>
											<Badge variant={u.mfa_enrolled ? "accent" : "warning"}>
												MFA
											</Badge>
										</Tooltip>
									)}
								</div>
								<p className="text-xs text-muted-foreground">
									{u.email ? `${u.email} · ` : ""}
									{grantedCount(u)} permissions · joined{" "}
									{formatDate(u.created_at)}
								</p>
								{usage && (
									<div className="mt-2 max-w-44 sm:hidden">
										<Progress value={pct} className="h-1.5" />
										<p className="mt-1 text-xs text-muted-foreground">
											{formatBytes(usage.used)}
											{usage.quota ? ` / ${formatBytes(usage.quota)}` : ""}
										</p>
									</div>
								)}
							</ListRow>
						);
					})}
				</div>
			)}

			<UserFormDialog
				open={formOpen}
				editing={editing}
				onClose={() => setFormOpen(false)}
			/>
			<PermissionsDialog user={permsFor} onClose={() => setPermsFor(null)} />
		</div>
	);
}

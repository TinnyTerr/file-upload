import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Ban,
	CheckCircle2,
	KeyRound,
	Monitor,
	ShieldAlert,
	Trash2,
	UserCheck,
} from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { Badge } from "public/src/components/ui/badge";
import { Button } from "public/src/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "public/src/components/ui/card";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "public/src/components/ui/dialog";
import { EmptyState } from "public/src/components/ui/empty-state";
import { Input } from "public/src/components/ui/input";
import { ListRow } from "public/src/components/ui/list-row";
import { Skeleton } from "public/src/components/ui/skeleton";
import { Tooltip } from "public/src/components/ui/tooltip";
import { useAuth } from "public/src/features/auth/hooks/auth";
import { authClient } from "public/src/lib/authClient";
import { formatDate } from "public/src/lib/time";

interface BetterAuthUser {
	id: string;
	name?: string | null;
	username?: string | null;
	email?: string | null;
	emailVerified?: boolean;
	role?: string | null;
	banned?: boolean | null;
	banReason?: string | null;
	twoFactorEnabled?: boolean | null;
	createdAt?: string | Date;
}

interface BetterAuthSession {
	id: string;
	token: string;
	ipAddress?: string | null;
	userAgent?: string | null;
	createdAt?: string | Date;
	expiresAt?: string | Date;
}

export function AuthTab() {
	const { user: me } = useAuth();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [filter, setFilter] = useState("");
	const [sessionsFor, setSessionsFor] = useState<BetterAuthUser | null>(null);
	const [busyId, setBusyId] = useState<string | null>(null);

	const usersQuery = useQuery({
		queryKey: ["better-auth", "admin", "users"],
		queryFn: async () => {
			const res = await authClient.admin.listUsers({
				query: { limit: 200 },
			});
			if (res.error) throw new Error(res.error.message);
			return (res.data?.users ?? []) as BetterAuthUser[];
		},
	});

	const sessionsQuery = useQuery({
		queryKey: ["better-auth", "admin", "sessions", sessionsFor?.id ?? null],
		queryFn: async () => {
			if (!sessionsFor) return [];
			const res = await authClient.admin.listUserSessions({
				userId: sessionsFor.id,
			});
			if (res.error) throw new Error(res.error.message);
			return (res.data?.sessions ?? []) as BetterAuthSession[];
		},
		enabled: !!sessionsFor,
	});

	const users = (usersQuery.data ?? []).filter((u) => {
		if (!filter.trim()) return true;
		const q = filter.toLowerCase();
		return (
			(u.username ?? "").toLowerCase().includes(q) ||
			(u.email ?? "").toLowerCase().includes(q) ||
			(u.name ?? "").toLowerCase().includes(q)
		);
	});

	async function handleBanToggle(u: BetterAuthUser) {
		setBusyId(u.id);
		try {
			if (u.banned) {
				const res = await authClient.admin.unbanUser({ userId: u.id });
				if (res.error) throw new Error(res.error.message);
				toast.success(`Unbanned ${u.username ?? u.email ?? u.id}`);
			} else {
				const res = await authClient.admin.banUser({
					userId: u.id,
					banReason: "Banned by administrator",
				});
				if (res.error) throw new Error(res.error.message);
				toast.success(`Banned ${u.username ?? u.email ?? u.id}`);
			}
			await queryClient.invalidateQueries({
				queryKey: ["better-auth", "admin", "users"],
			});
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Action failed");
		} finally {
			setBusyId(null);
		}
	}

	async function handleImpersonate(u: BetterAuthUser) {
		setBusyId(u.id);
		try {
			const res = await authClient.admin.impersonateUser({ userId: u.id });
			if (res.error) throw new Error(res.error.message);
			await queryClient.invalidateQueries();
			toast.success(`Now impersonating ${u.username ?? u.email ?? u.id}`);
			navigate("/");
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Impersonation failed");
		} finally {
			setBusyId(null);
		}
	}

	async function handleRevokeSession(token: string) {
		try {
			const res = await authClient.admin.revokeUserSession({
				sessionToken: token,
			});
			if (res.error) throw new Error(res.error.message);
			toast.success("Session revoked");
			await sessionsQuery.refetch();
		} catch (err) {
			toast.error(
				err instanceof Error ? err.message : "Failed to revoke session",
			);
		}
	}

	async function handleRevokeAllSessions(userId: string) {
		try {
			const res = await authClient.admin.revokeUserSessions({ userId });
			if (res.error) throw new Error(res.error.message);
			toast.success("All sessions revoked");
			await sessionsQuery.refetch();
		} catch (err) {
			toast.error(
				err instanceof Error ? err.message : "Failed to revoke sessions",
			);
		}
	}

	return (
		<div className="space-y-4">
			<Card>
				<CardHeader className="pb-2">
					<CardTitle className="flex items-center gap-2 text-base">
						<KeyRound className="size-4 text-primary" />
						Better Auth Dashboard &amp; Connection
					</CardTitle>
				</CardHeader>
				<CardContent className="space-y-2 text-xs text-muted-foreground">
					<p>
						Manage Better Auth users, active sessions, bans, and impersonation
						directly from this panel.
					</p>
					<div className="flex flex-wrap items-center gap-2">
						<Badge variant="secondary">Endpoint: /api/auth</Badge>
						<Badge variant="secondary">
							Plugins: admin, username, twoFactor, passkey
						</Badge>
					</div>
				</CardContent>
			</Card>

			<div className="flex items-center justify-between gap-3">
				<Input
					value={filter}
					onChange={(e) => setFilter(e.target.value)}
					placeholder="Filter Better Auth users..."
					className="max-w-xs"
				/>
			</div>

			{usersQuery.isLoading ? (
				<div className="space-y-2">
					{["a", "b", "c"].map((k) => (
						<Skeleton key={k} className="h-16" />
					))}
				</div>
			) : users.length === 0 ? (
				<EmptyState
					icon={ShieldAlert}
					title="No matching Better Auth users"
					description="Try a different search filter."
				/>
			) : (
				<div className="space-y-2">
					{users.map((u) => {
						const isSelf = String(me?.id) === String(u.id);
						const label = u.username || u.email || u.id;
						return (
							<ListRow
								key={u.id}
								trailing={
									<div className="flex items-center gap-1">
										<Tooltip content="Active sessions">
											<Button
												variant="ghost"
												size="icon"
												aria-label={`Sessions for ${label}`}
												onClick={() => setSessionsFor(u)}
											>
												<Monitor />
											</Button>
										</Tooltip>
										<Tooltip
											content={
												isSelf
													? "You can't impersonate yourself"
													: "Impersonate"
											}
										>
											<span>
												<Button
													variant="ghost"
													size="icon"
													aria-label={`Impersonate ${label}`}
													disabled={isSelf}
													loading={busyId === u.id}
													onClick={() => handleImpersonate(u)}
												>
													<UserCheck />
												</Button>
											</span>
										</Tooltip>
										<Tooltip
											content={
												isSelf
													? "You can't ban yourself"
													: u.banned
														? "Unban user"
														: "Ban user"
											}
										>
											<span>
												<Button
													variant="ghost"
													size="icon"
													aria-label={
														u.banned ? `Unban ${label}` : `Ban ${label}`
													}
													className={
														u.banned ? "text-emerald-400" : "text-destructive"
													}
													disabled={isSelf}
													loading={busyId === u.id}
													onClick={() => handleBanToggle(u)}
												>
													{u.banned ? <CheckCircle2 /> : <Ban />}
												</Button>
											</span>
										</Tooltip>
									</div>
								}
							>
								<div className="flex flex-wrap items-center gap-2">
									<span className="truncate text-sm font-medium">{label}</span>
									{u.role && (
										<Badge
											variant={u.role === "master" ? "accent" : "secondary"}
										>
											{u.role}
										</Badge>
									)}
									{u.twoFactorEnabled && <Badge variant="accent">2FA</Badge>}
									{u.banned && <Badge variant="destructive">Banned</Badge>}
								</div>
								<p className="text-xs text-muted-foreground">
									{u.email ? `${u.email} · ` : ""}
									{u.createdAt
										? `joined ${formatDate(String(u.createdAt))}`
										: ""}
									{u.banned && u.banReason ? ` · ${u.banReason}` : ""}
								</p>
							</ListRow>
						);
					})}
				</div>
			)}

			<Dialog
				open={!!sessionsFor}
				onOpenChange={(open) => {
					if (!open) setSessionsFor(null);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>
							Sessions for {sessionsFor?.username ?? sessionsFor?.email}
						</DialogTitle>
						<DialogDescription>
							Active Better Auth sessions for this user.
						</DialogDescription>
					</DialogHeader>
					<div className="space-y-2">
						{sessionsQuery.isLoading ? (
							<Skeleton className="h-20" />
						) : (sessionsQuery.data ?? []).length === 0 ? (
							<p className="text-sm text-muted-foreground">
								No active sessions.
							</p>
						) : (
							<>
								<div className="flex justify-end">
									<Button
										size="sm"
										variant="destructive"
										onClick={() =>
											sessionsFor && handleRevokeAllSessions(sessionsFor.id)
										}
									>
										Revoke all
									</Button>
								</div>
								{(sessionsQuery.data ?? []).map((s) => (
									<ListRow
										key={s.id}
										trailing={
											<Button
												variant="ghost"
												size="icon"
												className="text-destructive"
												aria-label="Revoke session"
												onClick={() => handleRevokeSession(s.token)}
											>
												<Trash2 />
											</Button>
										}
									>
										<div className="text-xs font-medium">
											{s.ipAddress || "Unknown IP"}
										</div>
										<p className="truncate text-xs text-muted-foreground">
											{s.userAgent || "Unknown client"}
										</p>
									</ListRow>
								))}
							</>
						)}
					</div>
				</DialogContent>
			</Dialog>
		</div>
	);
}

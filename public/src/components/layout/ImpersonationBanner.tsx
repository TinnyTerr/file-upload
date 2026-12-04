import { useQuery, useQueryClient } from "@tanstack/react-query";
import { UserCheck } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "public/src/components/ui/button";
import { useAuth } from "public/src/features/auth/hooks/auth";
import { authClient } from "public/src/lib/authClient";

/**
 * Banner shown across the authenticated shell when an admin is impersonating
 * another user via Better Auth's admin plugin.
 */
export function ImpersonationBanner() {
	const { user } = useAuth();
	const queryClient = useQueryClient();
	const [stopping, setStopping] = useState(false);

	const { data: sessionData } = useQuery({
		queryKey: ["better-auth", "session", user?.id ?? null],
		queryFn: async () => {
			const res = await authClient.getSession();
			return res.data ?? null;
		},
		enabled: !!user,
		staleTime: 30_000,
	});

	const impersonatedBy = (
		sessionData?.session as { impersonatedBy?: string | null } | undefined
	)?.impersonatedBy;

	if (!impersonatedBy || !user) return null;

	async function onStop() {
		setStopping(true);
		try {
			const res = await authClient.admin.stopImpersonating();
			if (res.error) {
				toast.error(res.error.message || "Failed to stop impersonating");
				return;
			}
			await queryClient.invalidateQueries();
			toast.success("Returned to your admin session");
		} catch (err) {
			toast.error(
				err instanceof Error ? err.message : "Failed to stop impersonating",
			);
		} finally {
			setStopping(false);
		}
	}

	return (
		<div
			role="status"
			className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/15 px-4 py-2 text-xs text-amber-200"
		>
			<div className="flex items-center gap-2 font-medium">
				<UserCheck className="size-4 text-amber-400" />
				<span>
					Impersonating{" "}
					<strong className="font-semibold">{user.username}</strong>
				</span>
			</div>
			<Button
				size="sm"
				variant="outline"
				className="h-7 border-amber-500/40 bg-transparent text-amber-100 hover:bg-amber-500/20"
				loading={stopping}
				onClick={onStop}
			>
				Stop impersonating
			</Button>
		</div>
	);
}

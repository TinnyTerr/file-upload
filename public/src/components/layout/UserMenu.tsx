import {
	LogOut,
	MessageSquareWarning,
	Settings,
	User as UserIcon,
} from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Badge } from "public/src/components/ui/badge";
import { Button } from "public/src/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "public/src/components/ui/dropdown-menu";
import { accountService } from "public/src/features/account/services/accountService";
import { useAuth } from "public/src/features/auth/hooks/auth";
import { cn } from "public/src/lib/cn";
import { feedbackAvailable, openFeedback } from "public/src/lib/sentry";

// SettingsModal pulls in the security tab's passkey/TOTP QR code renderer
// (the `qrcode` package), which has no reason to sit in every page's initial
// bundle when the modal is opened from a menu click. Loaded once, on first
// open; `mounted` then keeps it around so later opens/closes still animate.
const SettingsModal = lazy(() =>
	import("./SettingsModal").then((m) => ({ default: m.SettingsModal })),
);

function Avatar({
	user,
	size = 7,
}: {
	user: { id: number; username: string; has_avatar?: boolean };
	size?: number;
}) {
	const cls = `flex size-${size} shrink-0 items-center justify-center rounded-full overflow-hidden`;
	if (user.has_avatar) {
		return (
			<span className={cls}>
				<img
					src={accountService.avatarUrl(user.id)}
					alt={user.username}
					className="size-full object-cover"
				/>
			</span>
		);
	}
	return (
		<span
			className={cn(
				cls,
				"bg-brand-gradient text-xs font-semibold text-primary-foreground",
			)}
		>
			{user.username.slice(0, 2).toUpperCase()}
		</span>
	);
}

export function UserMenu({ collapsed = false }: { collapsed?: boolean }) {
	const { user, logout } = useAuth();
	const navigate = useNavigate();
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [settingsMounted, setSettingsMounted] = useState(false);

	const onLogout = async () => {
		await logout();
		navigate("/login", { replace: true });
	};

	if (!user) return null;

	const trigger = collapsed ? (
		<Button
			variant="ghost"
			size="icon"
			className="w-full justify-center"
			aria-label={`User menu for ${user.username}`}
		>
			<Avatar user={user} />
		</Button>
	) : (
		<Button
			variant="ghost"
			size="sm"
			className="min-w-0 flex-1 justify-start gap-2 px-2"
			aria-label={`User menu for ${user.username}`}
		>
			<Avatar user={user} />
			<span className="truncate text-sm font-medium" data-sentry-mask>
				{user.username}
			</span>
		</Button>
	);

	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
				<DropdownMenuContent
					align={collapsed ? "center" : "start"}
					side="top"
					className="w-56"
					sideOffset={8}
				>
					<DropdownMenuLabel
						className={cn(
							"flex items-center justify-between gap-2 normal-case",
							collapsed && "flex-col items-start gap-1",
						)}
					>
						<span className="flex items-center gap-2 text-sm font-medium text-foreground">
							<UserIcon className="size-4" />{" "}
							<span data-sentry-mask>{user.username}</span>
						</span>
						<Badge variant={user.role === "master" ? "accent" : "secondary"}>
							{user.role}
						</Badge>
					</DropdownMenuLabel>
					<DropdownMenuSeparator />
					<DropdownMenuItem
						onClick={() => {
							setSettingsMounted(true);
							setSettingsOpen(true);
						}}
					>
						<Settings /> Settings
					</DropdownMenuItem>
					{feedbackAvailable && (
						<DropdownMenuItem onClick={() => void openFeedback()}>
							<MessageSquareWarning /> Send feedback
						</DropdownMenuItem>
					)}
					<DropdownMenuSeparator />
					<DropdownMenuItem destructive onClick={onLogout}>
						<LogOut /> Sign out
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>

			{settingsMounted && (
				<Suspense fallback={null}>
					<SettingsModal open={settingsOpen} onOpenChange={setSettingsOpen} />
				</Suspense>
			)}
		</>
	);
}

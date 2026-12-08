import { useMutation, useQuery } from "@tanstack/react-query";
import {
	ArrowRight,
	Clapperboard,
	Crown,
	Monitor,
	Play,
	Plus,
	RefreshCw,
	Users,
} from "lucide-react";
import * as React from "react";
import { Link, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { PageHeader } from "../../../components/layout/PageHeader";
import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "../../../components/ui/card";
import { EmptyState } from "../../../components/ui/empty-state";
import { Input } from "../../../components/ui/input";
import { Label } from "../../../components/ui/label";
import { Skeleton } from "../../../components/ui/skeleton";
import { Switch } from "../../../components/ui/switch";
import { errorMessage } from "../../../config/api";
import { useAuth } from "../../auth/hooks/auth";
import { watchService } from "../services/watchService";
import type { WatchControlMode } from "../types";

export const GUEST_NAME_STORAGE_KEY = "fu_w2g_guest_name";

export interface RoomSelectorProps {
	onEnterRoom: (code: string) => void;
}

export function RoomSelector({ onEnterRoom }: RoomSelectorProps) {
	const { isAuthenticated } = useAuth();
	const [searchParams] = useSearchParams();
	const [joinCode, setJoinCode] = React.useState(
		() => searchParams.get("code")?.trim() ?? "",
	);
	const [guestName, setGuestName] = React.useState(() => {
		try {
			return sessionStorage.getItem(GUEST_NAME_STORAGE_KEY) ?? "";
		} catch {
			return "";
		}
	});
	const [allowEveryone, setAllowEveryone] = React.useState(false);
	const codeInputId = React.useId();
	const guestNameInputId = React.useId();
	const controlSwitchId = React.useId();

	const roomsQuery = useQuery({
		queryKey: ["w2g", "rooms"],
		queryFn: watchService.listRooms,
		enabled: isAuthenticated,
		refetchInterval: 10_000,
	});

	const createMutation = useMutation({
		mutationFn: (mode: WatchControlMode) => watchService.createRoom(mode),
		onSuccess: (res) => {
			onEnterRoom(res.code);
		},
		onError: (err) => {
			toast.error("Couldn't create room", { description: errorMessage(err) });
		},
	});

	const handleJoinSubmit = (e: React.FormEvent) => {
		e.preventDefault();
		const normalized = joinCode
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9-]/g, "");
		if (!normalized) return;
		if (!isAuthenticated) {
			try {
				if (guestName.trim()) {
					sessionStorage.setItem(GUEST_NAME_STORAGE_KEY, guestName.trim());
				} else {
					sessionStorage.removeItem(GUEST_NAME_STORAGE_KEY);
				}
			} catch {
				// ignore storage errors
			}
		}
		onEnterRoom(normalized);
	};

	const rooms = roomsQuery.data ?? [];

	if (!isAuthenticated) {
		return (
			<div className="mx-auto max-w-lg space-y-6 py-4">
				<PageHeader
					title="Watch Together"
					subtitle="Enter a room code to join a synced stream without signing in."
					icon={Monitor}
				/>
				<Card>
					<CardHeader>
						<CardTitle className="flex items-center gap-2 text-lg">
							<ArrowRight className="size-4 text-primary" aria-hidden="true" />
							Join with a code
						</CardTitle>
						<CardDescription>
							Paste the room code or invite link shared by the host.
						</CardDescription>
					</CardHeader>
					<CardContent>
						<form onSubmit={handleJoinSubmit} className="space-y-4">
							<div className="space-y-1.5">
								<Label htmlFor={codeInputId}>Room code</Label>
								<Input
									id={codeInputId}
									value={joinCode}
									onChange={(e) => setJoinCode(e.target.value)}
									placeholder="0195a3b4-..."
									autoComplete="off"
									spellCheck={false}
									maxLength={64}
									className="font-mono text-sm"
								/>
							</div>
							<div className="space-y-1.5">
								<Label htmlFor={guestNameInputId}>
									Display name (optional)
								</Label>
								<Input
									id={guestNameInputId}
									value={guestName}
									onChange={(e) => setGuestName(e.target.value)}
									placeholder="Guest"
									maxLength={24}
								/>
							</div>
							<Button
								type="submit"
								className="w-full"
								disabled={!joinCode.trim()}
							>
								Join Room
								<ArrowRight className="size-4" aria-hidden="true" />
							</Button>
							<p className="text-center text-xs text-muted-foreground">
								Want to host a room?{" "}
								<Link
									to="/login?next=/w2g"
									className="font-medium text-primary hover:underline"
								>
									Sign in
								</Link>
							</p>
						</form>
					</CardContent>
				</Card>
			</div>
		);
	}

	return (
		<div className="space-y-6">
			<PageHeader
				title="Watch Together"
				subtitle="Create a synced room or join friends to watch media together in real time."
				icon={Monitor}
			/>

			<div className="grid gap-4 md:grid-cols-2">
				{/* Create Room */}
				<Card className="flex flex-col justify-between">
					<CardHeader>
						<CardTitle className="flex items-center gap-2 text-lg">
							<Plus className="size-4 text-primary" aria-hidden="true" />
							Start a new room
						</CardTitle>
						<CardDescription>
							Create a lasting room with a shareable UUIDv7 code and guest
							invite link.
						</CardDescription>
					</CardHeader>
					<CardContent className="space-y-4">
						<div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-secondary/25 px-3 py-2.5">
							<div className="space-y-0.5">
								<Label
									htmlFor={controlSwitchId}
									className="text-sm font-medium"
								>
									Allow everyone to control playback
								</Label>
								<p className="text-xs text-muted-foreground">
									Otherwise only the room host can play, pause, seek, or switch
									videos.
								</p>
							</div>
							<Switch
								id={controlSwitchId}
								checked={allowEveryone}
								onCheckedChange={setAllowEveryone}
							/>
						</div>
						<Button
							type="button"
							className="w-full"
							disabled={createMutation.isPending}
							onClick={() =>
								createMutation.mutate(allowEveryone ? "everyone" : "host")
							}
						>
							<Plus className="size-4" aria-hidden="true" />
							{createMutation.isPending ? "Creating room…" : "Create Room"}
						</Button>
					</CardContent>
				</Card>

				{/* Join by Code */}
				<Card className="flex flex-col justify-between">
					<CardHeader>
						<CardTitle className="flex items-center gap-2 text-lg">
							<ArrowRight className="size-4 text-primary" aria-hidden="true" />
							Join with a code
						</CardTitle>
						<CardDescription>
							Enter a room code shared by the host to jump right in.
						</CardDescription>
					</CardHeader>
					<CardContent>
						<form onSubmit={handleJoinSubmit} className="space-y-4">
							<div className="space-y-1.5">
								<Label htmlFor={codeInputId}>Room code</Label>
								<Input
									id={codeInputId}
									value={joinCode}
									onChange={(e) => setJoinCode(e.target.value)}
									placeholder="0195a3b4-..."
									autoComplete="off"
									spellCheck={false}
									maxLength={64}
									className="font-mono text-sm"
								/>
							</div>
							<Button
								type="submit"
								variant="secondary"
								className="w-full"
								disabled={!joinCode.trim()}
							>
								Join Room
								<ArrowRight className="size-4" aria-hidden="true" />
							</Button>
						</form>
					</CardContent>
				</Card>
			</div>

			{/* Active Rooms */}
			<Card>
				<CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
					<div className="space-y-1">
						<CardTitle className="text-base">Active rooms</CardTitle>
						<CardDescription>
							Live Watch Together rooms currently running on this server.
						</CardDescription>
					</div>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						onClick={() => void roomsQuery.refetch()}
						disabled={roomsQuery.isFetching}
						aria-label="Refresh active rooms"
					>
						<RefreshCw
							className={`size-4 ${roomsQuery.isFetching ? "animate-spin" : ""}`}
							aria-hidden="true"
						/>
						Refresh
					</Button>
				</CardHeader>
				<CardContent>
					{roomsQuery.isLoading ? (
						<div className="space-y-2">
							<Skeleton className="h-14 w-full rounded-lg" />
							<Skeleton className="h-14 w-full rounded-lg" />
						</div>
					) : rooms.length === 0 ? (
						<EmptyState
							icon={Clapperboard}
							title="No active rooms"
							description="Create a room above to start watching with others."
						/>
					) : (
						<ul className="divide-y divide-border/60 rounded-lg border border-border/70">
							{rooms.map((room) => (
								<li
									key={room.code}
									className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
								>
									<div className="min-w-0 space-y-1">
										<div className="flex flex-wrap items-center gap-2">
											<span className="truncate font-mono text-xs font-semibold text-foreground">
												{room.code}
											</span>
											<Badge variant="outline" className="gap-1 text-xs">
												<Crown className="size-3" aria-hidden="true" />
												{room.hostUsername}
											</Badge>
											<Badge variant="secondary" className="gap-1 text-xs">
												<Users className="size-3" aria-hidden="true" />
												{room.participantCount}
											</Badge>
											{room.playing && (
												<Badge className="gap-1 text-xs">
													<Play
														className="size-2.5 fill-current"
														aria-hidden="true"
													/>
													Playing
												</Badge>
											)}
										</div>
										<p className="truncate text-xs text-muted-foreground">
											{room.mediaTitle ?? "No video selected yet"}
										</p>
									</div>
									<Button
										type="button"
										size="sm"
										variant="secondary"
										onClick={() => onEnterRoom(room.code)}
									>
										Join
										<ArrowRight className="size-3.5" aria-hidden="true" />
									</Button>
								</li>
							))}
						</ul>
					)}
				</CardContent>
			</Card>
		</div>
	);
}

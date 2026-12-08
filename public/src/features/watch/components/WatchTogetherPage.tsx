import { useQuery } from "@tanstack/react-query";
import {
	AlertCircle,
	AlertTriangle,
	CheckCircle2,
	Clapperboard,
	Crown,
	Download,
	Film,
	HardDrive,
	Loader2,
	LogOut,
	MessageSquare,
	RefreshCw,
	Send,
	ShieldCheck,
	Sparkles,
	Users,
	Volume2,
	Wifi,
	WifiOff,
	X,
} from "lucide-react";
import * as React from "react";
import { useSearchParams } from "react-router-dom";
import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Card } from "../../../components/ui/card";
import { CopyButton } from "../../../components/ui/copy-button";
import { EmptyState } from "../../../components/ui/empty-state";
import { Input } from "../../../components/ui/input";
import { Label } from "../../../components/ui/label";
import { Switch } from "../../../components/ui/switch";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "../../../components/ui/tabs";
import { UserAvatar } from "../../../components/ui/user-avatar";
import { formatBytes } from "../../../lib/bytes";
import { cn } from "../../../lib/cn";
import { usePageTitle } from "../../../lib/usePageTitle";
import { useAuth } from "../../auth/hooks/auth";
import { useWatchRoom } from "../hooks/useWatchRoom";
import {
	hashAndVerifyLocalFile,
	type LocalFileHashResult,
} from "../lib/localFileHash";
import {
	checkMediaCompatibility,
	type MediaCompatibilityReport,
} from "../lib/mediaCompatibility";
import { watchService } from "../services/watchService";
import type { WatchPlaybackState } from "../types";
import { MediaPickerDialog } from "./MediaPickerDialog";
import { GUEST_NAME_STORAGE_KEY, RoomSelector } from "./RoomSelector";
import { VideoPlayer, type VideoPlayerHandle } from "./VideoPlayer";

const DRIFT_TOLERANCE_SECONDS = 0.65;
const DRIFT_CHECK_INTERVAL_MS = 2000;

function formatChatTime(ts: number): string {
	const d = new Date(ts);
	return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

interface LocalSourceState {
	fileName: string;
	objectUrl: string;
	hashing: boolean;
	verification: LocalFileHashResult | null;
}

export function WatchTogetherPage() {
	const [searchParams, setSearchParams] = useSearchParams();
	const rawCode = searchParams.get("code");
	const code = rawCode ? rawCode.trim().toLowerCase() : null;

	const enterRoom = React.useCallback(
		(nextCode: string) => {
			setSearchParams({ code: nextCode.trim().toLowerCase() });
		},
		[setSearchParams],
	);

	const leaveRoom = React.useCallback(() => {
		setSearchParams({});
	}, [setSearchParams]);

	if (!code) {
		return <RoomSelector onEnterRoom={enterRoom} />;
	}

	return <WatchRoomView code={code} onLeave={leaveRoom} />;
}

function WatchRoomView({
	code,
	onLeave,
}: {
	code: string;
	onLeave: () => void;
}) {
	usePageTitle(`Watch Together`);

	const { user, isAuthenticated } = useAuth();
	const playerRef = React.useRef<VideoPlayerHandle>(null);
	const latestPlaybackRef = React.useRef<WatchPlaybackState | null>(null);
	const suppressEnforceRef = React.useRef(false);
	const chatEndRef = React.useRef<HTMLDivElement>(null);
	const fileInputRef = React.useRef<HTMLInputElement>(null);

	const [pickerOpen, setPickerOpen] = React.useState(false);
	const [autoplayBlocked, setAutoplayBlocked] = React.useState(false);
	const [chatInput, setChatInput] = React.useState("");
	const [compat, setCompat] = React.useState<MediaCompatibilityReport | null>(
		null,
	);
	const [localSource, setLocalSource] = React.useState<LocalSourceState | null>(
		null,
	);
	const chatInputId = React.useId();
	const controlSwitchId = React.useId();

	const guestName = React.useMemo(() => {
		if (isAuthenticated) return undefined;
		try {
			return sessionStorage.getItem(GUEST_NAME_STORAGE_KEY) ?? undefined;
		} catch {
			return undefined;
		}
	}, [isAuthenticated]);

	const applyPlaybackToPlayer = React.useCallback(
		(
			playback: WatchPlaybackState,
			offsetMs: number,
			opts: { forceSeek?: boolean } = {},
		) => {
			latestPlaybackRef.current = playback;
			const handle = playerRef.current;
			const video = handle?.getVideoElement();
			if (!handle || !video) return;

			suppressEnforceRef.current = true;
			try {
				if (video.playbackRate !== playback.playbackRate) {
					handle.setPlaybackRate(playback.playbackRate);
				}

				const serverNow = Date.now() + offsetMs;
				const targetTime = playback.playing
					? playback.position +
						Math.max(0, (serverNow - playback.updatedAt) / 1000) *
							playback.playbackRate
					: playback.position;

				const drift = Math.abs(video.currentTime - targetTime);
				if (
					video.readyState >= 1 &&
					(opts.forceSeek || drift > DRIFT_TOLERANCE_SECONDS)
				) {
					handle.seek(targetTime);
				}

				if (playback.playing) {
					if (video.paused && !video.ended) {
						handle
							.play()
							.then(() => setAutoplayBlocked(false))
							.catch(() => setAutoplayBlocked(true));
					}
				} else {
					setAutoplayBlocked(false);
					if (!video.paused) {
						handle.pause();
					}
				}
			} finally {
				queueMicrotask(() => {
					suppressEnforceRef.current = false;
				});
			}
		},
		[],
	);

	const {
		status,
		errorMessage,
		room,
		chat,
		selfClientId,
		clockOffsetMs,
		computeTargetTime,
		sendPlay,
		sendPause,
		sendSeek,
		sendRate,
		sendSetMedia,
		sendSetControlMode,
		sendTransferHost,
		sendChat,
		requestSync,
	} = useWatchRoom(code, {
		guestName,
		onPlaybackSync: (playback, meta) => {
			applyPlaybackToPlayer(playback, meta.clockOffsetMs, {
				forceSeek:
					meta.action === "seek" ||
					meta.action === "sync" ||
					meta.action === "init",
			});
		},
	});

	// Run browser codec compatibility probe whenever the room's media changes.
	const mediaCodecs = room?.media?.codecs;
	React.useEffect(() => {
		let cancelled = false;
		if (!mediaCodecs) {
			setCompat(null);
			return;
		}
		void checkMediaCompatibility(mediaCodecs).then((report) => {
			if (!cancelled) setCompat(report);
		});
		return () => {
			cancelled = true;
		};
	}, [mediaCodecs]);

	// Clear any attached local file whenever the room switches media.
	const roomMediaSrc = room?.media?.src;
	const prevMediaSrcRef = React.useRef<string | undefined>(roomMediaSrc);
	React.useEffect(() => {
		if (prevMediaSrcRef.current === roomMediaSrc) return;
		prevMediaSrcRef.current = roomMediaSrc;
		setLocalSource((prev) => {
			if (prev) URL.revokeObjectURL(prev.objectUrl);
			return null;
		});
	}, [roomMediaSrc]);

	// Revoke local object URL on unmount.
	React.useEffect(() => {
		return () => {
			setLocalSource((prev) => {
				if (prev) URL.revokeObjectURL(prev.objectUrl);
				return null;
			});
		};
	}, []);

	const isHost = Boolean(user && room && room.hostUserId === user.id);
	const canControl = Boolean(
		room && (isHost || room.controlMode === "everyone"),
	);
	const capabilitiesQuery = useQuery({
		queryKey: ["w2g", "capabilities"],
		queryFn: watchService.capabilities,
		staleTime: 60_000,
	});
	const ffmpegReady = capabilitiesQuery.data?.ffmpeg_ready ?? false;
	const canToggleOptimize = Boolean(
		canControl &&
			ffmpegReady &&
			room?.media &&
			(room.media.kind === "library" || room.media.kind === "file") &&
			room.media.fileId,
	);
	const handleToggleOptimize = () => {
		const m = room?.media;
		if (!m?.fileId || (m.kind !== "library" && m.kind !== "file")) return;
		sendSetMedia({
			kind: m.kind,
			fileId: m.fileId,
			optimizeForNetwork: !m.optimized,
		});
	};
	const inviteUrl = `${window.location.origin}/w2g?code=${encodeURIComponent(code)}`;

	const activeVideoSrc = localSource?.objectUrl ?? room?.media?.src;

	// Re-apply room playback once a newly loaded video's metadata is ready.
	React.useEffect(() => {
		const video = playerRef.current?.getVideoElement();
		if (!video || !activeVideoSrc) return;
		const onReady = () => {
			const pb = latestPlaybackRef.current;
			if (pb) {
				applyPlaybackToPlayer(pb, clockOffsetMs, { forceSeek: true });
			}
		};
		video.addEventListener("loadedmetadata", onReady);
		if (video.readyState >= 1) onReady();
		return () => {
			video.removeEventListener("loadedmetadata", onReady);
		};
	}, [activeVideoSrc, applyPlaybackToPlayer, clockOffsetMs]);

	// Continuously listen to native <video> events so hardware media keys, PiP
	// controls, or browser UI cannot desync a viewer (or leave a viewer paused
	// while the drift loop jumps their scrubber forward).
	React.useEffect(() => {
		const video = playerRef.current?.getVideoElement();
		if (!video || !activeVideoSrc) return;

		const enforceAuthoritativeState = () => {
			if (suppressEnforceRef.current) return;
			const pb = latestPlaybackRef.current;
			if (!pb) return;

			if (!canControl) {
				// Viewer tried to pause/play/seek/change rate via OS media keys or PiP:
				// snap immediately back to the room's authoritative state.
				const target = computeTargetTime(pb);
				const needsPlaySync = pb.playing
					? video.paused && !video.ended
					: !video.paused;
				const needsSeek =
					video.readyState >= 1 &&
					Math.abs(video.currentTime - target) > DRIFT_TOLERANCE_SECONDS;
				const needsRate = video.playbackRate !== pb.playbackRate;
				if (needsPlaySync || needsSeek || needsRate) {
					applyPlaybackToPlayer(pb, clockOffsetMs, { forceSeek: needsSeek });
				}
				return;
			}

			// Controller used OS media keys or PiP play/pause outside the custom buttons:
			// propagate that state change to the room so everyone stays in sync.
			if (video.paused && pb.playing && !video.ended) {
				sendPause(video.currentTime);
			} else if (!video.paused && !pb.playing) {
				sendPlay(video.currentTime);
			}
		};

		video.addEventListener("play", enforceAuthoritativeState);
		video.addEventListener("pause", enforceAuthoritativeState);
		video.addEventListener("seeked", enforceAuthoritativeState);
		video.addEventListener("ratechange", enforceAuthoritativeState);
		return () => {
			video.removeEventListener("play", enforceAuthoritativeState);
			video.removeEventListener("pause", enforceAuthoritativeState);
			video.removeEventListener("seeked", enforceAuthoritativeState);
			video.removeEventListener("ratechange", enforceAuthoritativeState);
		};
	}, [
		activeVideoSrc,
		canControl,
		clockOffsetMs,
		computeTargetTime,
		applyPlaybackToPlayer,
		sendPause,
		sendPlay,
	]);

	// Intercept OS / hardware Media Session keys (keyboard media keys, AirPods,
	// Lock Screen, PiP). Viewers are locked to room state; controllers broadcast.
	React.useEffect(() => {
		if (
			typeof navigator === "undefined" ||
			!("mediaSession" in navigator) ||
			!activeVideoSrc
		) {
			return;
		}
		const ms = navigator.mediaSession;
		const setHandler = (
			action: MediaSessionAction,
			handler: MediaSessionActionHandler | null,
		) => {
			try {
				ms.setActionHandler(action, handler);
			} catch {
				// Some browsers don't support every action name.
			}
		};

		const snapViewer = () => {
			const pb = latestPlaybackRef.current;
			if (pb) applyPlaybackToPlayer(pb, clockOffsetMs, { forceSeek: true });
		};

		if (!canControl) {
			setHandler("play", snapViewer);
			setHandler("pause", snapViewer);
			setHandler("seekbackward", snapViewer);
			setHandler("seekforward", snapViewer);
			setHandler("seekto", snapViewer);
		} else {
			setHandler("play", () => {
				const t = playerRef.current?.getCurrentTime() ?? 0;
				void playerRef.current?.play();
				sendPlay(t);
			});
			setHandler("pause", () => {
				const t = playerRef.current?.getCurrentTime() ?? 0;
				playerRef.current?.pause();
				sendPause(t);
			});
			setHandler("seekbackward", (details) => {
				const offset = details.seekOffset ?? 10;
				const next = Math.max(
					0,
					(playerRef.current?.getCurrentTime() ?? 0) - offset,
				);
				playerRef.current?.seek(next);
				sendSeek(next);
			});
			setHandler("seekforward", (details) => {
				const offset = details.seekOffset ?? 10;
				const dur =
					playerRef.current?.getDuration() || Number.POSITIVE_INFINITY;
				const next = Math.min(
					dur,
					(playerRef.current?.getCurrentTime() ?? 0) + offset,
				);
				playerRef.current?.seek(next);
				sendSeek(next);
			});
			setHandler("seekto", (details) => {
				if (typeof details.seekTime === "number") {
					playerRef.current?.seek(details.seekTime);
					sendSeek(details.seekTime);
				}
			});
		}

		return () => {
			setHandler("play", null);
			setHandler("pause", null);
			setHandler("seekbackward", null);
			setHandler("seekforward", null);
			setHandler("seekto", null);
		};
	}, [
		activeVideoSrc,
		canControl,
		clockOffsetMs,
		applyPlaybackToPlayer,
		sendPlay,
		sendPause,
		sendSeek,
	]);

	// Periodic drift + play-state enforcement safety net.
	React.useEffect(() => {
		const id = window.setInterval(() => {
			const pb = latestPlaybackRef.current;
			const handle = playerRef.current;
			const video = handle?.getVideoElement();
			if (!pb || !handle || !video || video.readyState < 1) {
				return;
			}
			const target = computeTargetTime(pb);
			const needsSeek =
				Math.abs(video.currentTime - target) > DRIFT_TOLERANCE_SECONDS;
			const needsRate = video.playbackRate !== pb.playbackRate;
			const needsPlaySync = pb.playing
				? video.paused && !video.ended && !autoplayBlocked
				: !video.paused;

			if (needsSeek || needsRate || needsPlaySync) {
				applyPlaybackToPlayer(pb, clockOffsetMs, { forceSeek: needsSeek });
			}
		}, DRIFT_CHECK_INTERVAL_MS);
		return () => window.clearInterval(id);
	}, [
		computeTargetTime,
		applyPlaybackToPlayer,
		clockOffsetMs,
		autoplayBlocked,
	]);

	// Auto-scroll chat when new messages arrive.
	const chatCount = chat.length;
	React.useEffect(() => {
		if (chatCount === 0) return;
		chatEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
	}, [chatCount]);

	const handleChatSubmit = (e: React.FormEvent) => {
		e.preventDefault();
		const text = chatInput.trim();
		if (!text) return;
		sendChat(text);
		setChatInput("");
	};

	const handleResumeBlockedAutoplay = () => {
		const pb = latestPlaybackRef.current;
		if (pb) {
			applyPlaybackToPlayer(pb, clockOffsetMs, { forceSeek: true });
		}
	};

	const handleLocalFileChange = async (
		e: React.ChangeEvent<HTMLInputElement>,
	) => {
		const file = e.target.files?.[0];
		e.target.value = "";
		if (!file) return;

		const objectUrl = URL.createObjectURL(file);
		setLocalSource((prev) => {
			if (prev) URL.revokeObjectURL(prev.objectUrl);
			return {
				fileName: file.name,
				objectUrl,
				hashing: true,
				verification: null,
			};
		});

		const result = await hashAndVerifyLocalFile(file, {
			sha256: room?.media?.sha256,
			sizeBytes: room?.media?.sizeBytes,
		});

		setLocalSource((prev) =>
			prev && prev.objectUrl === objectUrl
				? { ...prev, hashing: false, verification: result }
				: prev,
		);
	};

	const clearLocalFile = () => {
		setLocalSource((prev) => {
			if (prev) URL.revokeObjectURL(prev.objectUrl);
			return null;
		});
	};

	if (status === "not_found") {
		return (
			<div className="py-12">
				<EmptyState
					icon={AlertCircle}
					title="Room not found"
					description={
						errorMessage ?? `Room "${code}" does not exist or has expired.`
					}
					action={
						<Button type="button" onClick={onLeave}>
							Back to Watch Together
						</Button>
					}
				/>
			</div>
		);
	}

	const syncBadge = (
		<div className="flex items-center gap-1.5 rounded-full border border-white/15 bg-black/65 px-2.5 py-1 text-xs font-medium text-white backdrop-blur-md">
			{status === "connected" ? (
				<>
					<span className="size-2 rounded-full bg-emerald-400" />
					<span>{localSource ? "Local · Synced" : "Synced"}</span>
				</>
			) : status === "reconnecting" ? (
				<>
					<WifiOff className="size-3.5 text-amber-400" aria-hidden="true" />
					<span>Reconnecting…</span>
				</>
			) : (
				<>
					<Wifi
						className="size-3.5 animate-pulse text-sky-400"
						aria-hidden="true"
					/>
					<span>Connecting…</span>
				</>
			)}
		</div>
	);

	return (
		<div className="space-y-4">
			{/* Top Room Bar */}
			<div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/80 bg-card/60 px-4 py-3">
				<div className="flex min-w-0 flex-wrap items-center gap-2.5">
					<div className="flex min-w-0 items-center gap-2">
						<span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
							Room
						</span>
						<span
							title={code}
							className="max-w-[14rem] truncate rounded-md border border-border bg-secondary/60 px-2 py-0.5 font-mono text-xs font-semibold sm:max-w-[22rem]"
						>
							{code}
						</span>
					</div>
					<CopyButton
						value={inviteUrl}
						label="Copy invite"
						tooltip="Copy invite link"
						variant="outline"
					/>
					<Badge variant={isHost ? "default" : "secondary"} className="gap-1">
						{isHost ? (
							<>
								<Crown className="size-3" aria-hidden="true" />
								Host
							</>
						) : canControl ? (
							"Co-control"
						) : isAuthenticated ? (
							"Viewer"
						) : (
							"Guest"
						)}
					</Badge>
				</div>

				<div className="flex flex-wrap items-center gap-2">
					{canControl && (
						<Button type="button" size="sm" onClick={() => setPickerOpen(true)}>
							<Film className="size-4" aria-hidden="true" />
							{room?.media ? "Change video" : "Choose video"}
						</Button>
					)}
					<Button
						type="button"
						size="sm"
						variant="outline"
						onClick={requestSync}
						disabled={status !== "connected"}
					>
						<RefreshCw className="size-3.5" aria-hidden="true" />
						Resync
					</Button>
					<Button type="button" size="sm" variant="ghost" onClick={onLeave}>
						<LogOut className="size-3.5" aria-hidden="true" />
						Leave
					</Button>
				</div>
			</div>

			{/* Codec incompatibility warning */}
			{compat &&
				(compat.status === "unsupported" || compat.status === "partial") &&
				compat.warnings.length > 0 && (
					<div
						role="alert"
						className={cn(
							"flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm",
							compat.status === "unsupported"
								? "border-destructive/40 bg-destructive/10 text-destructive"
								: "border-amber-500/40 bg-amber-500/10 text-amber-200",
						)}
					>
						<div className="flex items-start gap-2.5">
							<AlertTriangle
								className="mt-0.5 size-4 shrink-0"
								aria-hidden="true"
							/>
							<div className="space-y-0.5">
								<p className="font-medium">
									{compat.status === "unsupported"
										? "Your browser may not be able to play this video"
										: "Partial browser codec support"}
								</p>
								<p className="text-xs opacity-90">
									{compat.warnings.join(" ")}
								</p>
							</div>
						</div>
						{room?.media?.downloadUrl && (
							<Button asChild size="sm" variant="secondary">
								<a href={room.media.downloadUrl} download={room.media.title}>
									<Download className="size-3.5" aria-hidden="true" />
									Download file
								</a>
							</Button>
						)}
					</div>
				)}

			{/* Autoplay-blocked prompt */}
			{autoplayBlocked && (
				<div
					role="status"
					aria-live="polite"
					className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/30 bg-primary/10 px-4 py-2.5 text-sm"
				>
					<div className="flex items-center gap-2">
						<Volume2 className="size-4 text-primary" aria-hidden="true" />
						<span>
							Your browser paused autoplay. Click to jump into live playback.
						</span>
					</div>
					<Button type="button" size="sm" onClick={handleResumeBlockedAutoplay}>
						Sync &amp; Play
					</Button>
				</div>
			)}

			{/* Main Stage + Sidebar */}
			<div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
				{/* Video Player + Pre-download / Local File / Codec Bar */}
				<div className="space-y-3">
					<VideoPlayer
						ref={playerRef}
						src={activeVideoSrc}
						title={room?.media?.title ?? "Watch Together"}
						subtitle={
							localSource
								? `Playing local file: ${localSource.fileName}`
								: room?.media?.collectionTitle
									? `From ${room.media.collectionTitle}`
									: !canControl && room?.media
										? "Playback is controlled by the host"
										: undefined
						}
						headerRight={syncBadge}
						disableControls={!canControl}
						onPlayStateChange={(playing, time) => {
							if (playing) sendPlay(time);
							else sendPause(time);
						}}
						onSeek={(time) => sendSeek(time)}
						onRateChange={(rate) =>
							sendRate(rate, playerRef.current?.getCurrentTime() ?? 0)
						}
						emptyState={
							<div className="relative flex flex-col items-center gap-3 text-center">
								<div className="flex size-14 items-center justify-center rounded-2xl border border-white/10 bg-white/5 text-primary shadow-lg backdrop-blur-md">
									<Clapperboard className="size-6" aria-hidden="true" />
								</div>
								<div className="space-y-1">
									<p className="text-sm font-medium text-white/90">
										No video loaded yet
									</p>
									<p className="text-xs text-white/60">
										{canControl
											? "Pick a video from your library or paste a URL to start watching."
											: "Waiting for the host to select a video…"}
									</p>
								</div>
								{canControl && (
									<Button
										type="button"
										size="sm"
										onClick={() => setPickerOpen(true)}
									>
										<Film className="size-4" aria-hidden="true" />
										Choose video
									</Button>
								)}
							</div>
						}
					/>

					{/* Pre-download, Local File Hashing & Codec Info Bar */}
					{room?.media && (
						<div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 bg-card/50 px-3.5 py-2.5 text-xs">
							<div className="flex flex-wrap items-center gap-2">
								{compat && (
									<Badge
										variant={
											compat.status === "playable"
												? "secondary"
												: compat.status === "unsupported"
													? "destructive"
													: "outline"
										}
										className="gap-1 text-[11px]"
									>
										{compat.status === "playable" ? (
											<CheckCircle2
												className="size-3 text-emerald-400"
												aria-hidden="true"
											/>
										) : (
											<AlertTriangle className="size-3" aria-hidden="true" />
										)}
										{compat.container.toUpperCase()}
										{compat.video?.label ? ` · ${compat.video.label}` : ""}
										{compat.video?.hwAccelerated ? " (HW)" : ""}
										{compat.audio?.label ? ` · ${compat.audio.label}` : ""}
									</Badge>
								)}

								{room.media.optimized && (
									<Badge
										variant="secondary"
										className="gap-1 border-primary/30 bg-primary/15 text-[11px] text-primary"
									>
										<Sparkles className="size-3" aria-hidden="true" />
										FFmpeg{" "}
										{room.media.optimizeMode === "remux"
											? "faststart"
											: "optimized"}
									</Badge>
								)}

								{room.media.sizeBytes ? (
									<span className="font-mono text-muted-foreground tabular-nums">
										{formatBytes(room.media.sizeBytes)}
									</span>
								) : null}

								{localSource && (
									<div className="flex items-center gap-1.5">
										{localSource.hashing ? (
											<Badge variant="outline" className="gap-1 text-[11px]">
												<Loader2
													className="size-3 animate-spin"
													aria-hidden="true"
												/>
												Hashing local file…
											</Badge>
										) : localSource.verification?.status === "matched" ? (
											<Badge
												variant="secondary"
												className="gap-1 border-emerald-500/30 bg-emerald-500/15 text-[11px] text-emerald-300"
											>
												<ShieldCheck className="size-3" aria-hidden="true" />
												Local · SHA-256 verified
											</Badge>
										) : localSource.verification?.status === "mismatch" ? (
											<Badge
												variant="destructive"
												className="gap-1 text-[11px]"
												title={localSource.verification.reason}
											>
												<AlertTriangle className="size-3" aria-hidden="true" />
												Local · Hash mismatch
											</Badge>
										) : (
											<Badge
												variant="outline"
												className="gap-1 text-[11px]"
												title={
													localSource.verification?.status === "unavailable"
														? localSource.verification.reason
														: undefined
												}
											>
												<HardDrive className="size-3" aria-hidden="true" />
												Local file
											</Badge>
										)}
										<Button
											type="button"
											variant="ghost"
											size="sm"
											className="h-6 px-1.5 text-[11px]"
											onClick={clearLocalFile}
										>
											<X className="size-3" aria-hidden="true" />
											Use stream
										</Button>
									</div>
								)}
							</div>

							<div className="flex flex-wrap items-center gap-2">
								{canToggleOptimize && (
									<Button
										type="button"
										size="sm"
										variant={room.media.optimized ? "secondary" : "outline"}
										className="h-7 px-2.5 text-xs"
										onClick={handleToggleOptimize}
									>
										<Sparkles className="size-3.5" aria-hidden="true" />
										{room.media.optimized
											? "Use original"
											: "Optimize for network"}
									</Button>
								)}
								<input
									ref={fileInputRef}
									type="file"
									accept="video/*,audio/*"
									onChange={(e) => void handleLocalFileChange(e)}
									className="hidden"
									aria-label="Select local copy of media file"
								/>
								<Button
									type="button"
									size="sm"
									variant="outline"
									className="h-7 px-2.5 text-xs"
									onClick={() => fileInputRef.current?.click()}
								>
									<HardDrive className="size-3.5" aria-hidden="true" />
									{localSource ? "Switch local file" : "Use local file"}
								</Button>
								{room.media.downloadUrl && (
									<Button
										asChild
										size="sm"
										variant="secondary"
										className="h-7 px-2.5 text-xs"
									>
										<a
											href={room.media.downloadUrl}
											download={room.media.title}
										>
											<Download className="size-3.5" aria-hidden="true" />
											Download
										</a>
									</Button>
								)}
							</div>
						</div>
					)}
				</div>

				{/* Sidebar: Chat & Participants */}
				<Card className="flex h-[540px] flex-col overflow-hidden p-3 lg:h-auto lg:max-h-[calc(100vh-14rem)]">
					<Tabs defaultValue="chat" className="flex min-h-0 flex-1 flex-col">
						<TabsList className="grid w-full shrink-0 grid-cols-2">
							<TabsTrigger value="chat">
								<MessageSquare className="size-3.5" aria-hidden="true" />
								Chat
							</TabsTrigger>
							<TabsTrigger value="people">
								<Users className="size-3.5" aria-hidden="true" />
								People ({room?.participants.length ?? 0})
							</TabsTrigger>
						</TabsList>

						{/* Chat Tab */}
						<TabsContent
							value="chat"
							className="mt-3 flex min-h-0 flex-1 flex-col gap-3"
						>
							<div
								aria-live="polite"
								aria-label="Room chat messages"
								className="min-h-0 flex-1 space-y-2.5 overflow-y-auto pr-1"
							>
								{chat.length === 0 ? (
									<p className="py-8 text-center text-xs text-muted-foreground">
										Say hello to the room!
									</p>
								) : (
									chat.map((msg) =>
										msg.kind === "system" ? (
											<p
												key={msg.id}
												className="py-0.5 text-center text-[11px] text-muted-foreground"
											>
												{msg.text}
											</p>
										) : (
											<div
												key={msg.id}
												className="flex items-start gap-2 text-sm"
											>
												{msg.username && (
													<UserAvatar
														userId={msg.userId ?? 0}
														username={msg.username}
														hasAvatar={Boolean(msg.hasAvatar && msg.userId)}
														size="sm"
														className="mt-0.5"
													/>
												)}
												<div className="min-w-0 flex-1">
													<div className="flex items-baseline gap-1.5">
														<span className="truncate text-xs font-semibold">
															{msg.username}
														</span>
														<span className="text-[10px] text-muted-foreground tabular-nums">
															{formatChatTime(msg.timestamp)}
														</span>
													</div>
													<p className="break-words text-xs leading-relaxed text-foreground/90">
														{msg.text}
													</p>
												</div>
											</div>
										),
									)
								)}
								<div ref={chatEndRef} />
							</div>

							<form
								onSubmit={handleChatSubmit}
								className="flex shrink-0 items-center gap-2 pt-1"
							>
								<Label htmlFor={chatInputId} className="sr-only">
									Send a chat message
								</Label>
								<Input
									id={chatInputId}
									value={chatInput}
									onChange={(e) => setChatInput(e.target.value)}
									placeholder="Send a message…"
									maxLength={500}
									disabled={status !== "connected"}
									className="h-9 text-sm"
								/>
								<Button
									type="submit"
									size="icon"
									className="size-9 shrink-0"
									disabled={status !== "connected" || !chatInput.trim()}
									aria-label="Send message"
								>
									<Send className="size-4" aria-hidden="true" />
								</Button>
							</form>
						</TabsContent>

						{/* Participants Tab */}
						<TabsContent
							value="people"
							className="mt-3 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto"
						>
							{isHost && (
								<div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-secondary/25 px-3 py-2">
									<div className="space-y-0.5">
										<Label
											htmlFor={controlSwitchId}
											className="text-xs font-medium"
										>
											Everyone can control
										</Label>
										<p className="text-[11px] text-muted-foreground">
											Let all participants play, pause &amp; seek
										</p>
									</div>
									<Switch
										id={controlSwitchId}
										checked={room?.controlMode === "everyone"}
										onCheckedChange={(checked) =>
											sendSetControlMode(checked ? "everyone" : "host")
										}
									/>
								</div>
							)}

							<ul className="space-y-1.5">
								{(room?.participants ?? []).map((p) => {
									const isSelf =
										(user && p.userId === user.id) ||
										p.clientId === selfClientId;
									return (
										<li
											key={p.clientId}
											className={cn(
												"flex items-center justify-between gap-2 rounded-lg border border-border/50 px-2.5 py-2",
												isSelf && "bg-secondary/35",
											)}
										>
											<div className="flex min-w-0 items-center gap-2">
												<UserAvatar
													userId={p.userId ?? 0}
													username={p.username}
													hasAvatar={Boolean(p.hasAvatar && p.userId)}
													size="sm"
												/>
												<span className="truncate text-sm font-medium">
													{p.username}
													{isSelf && (
														<span className="ml-1 text-xs font-normal text-muted-foreground">
															(you)
														</span>
													)}
												</span>
											</div>
											<div className="flex shrink-0 items-center gap-1.5">
												{p.isHost ? (
													<Badge
														variant="default"
														className="gap-1 text-[10px]"
													>
														<Crown className="size-2.5" aria-hidden="true" />
														Host
													</Badge>
												) : p.isGuest ? (
													<Badge variant="outline" className="text-[10px]">
														Guest
													</Badge>
												) : (
													isHost &&
													p.userId !== null && (
														<Button
															type="button"
															variant="ghost"
															size="sm"
															className="h-7 px-2 text-xs"
															onClick={() =>
																p.userId !== null && sendTransferHost(p.userId)
															}
														>
															Make host
														</Button>
													)
												)}
											</div>
										</li>
									);
								})}
							</ul>
						</TabsContent>
					</Tabs>
				</Card>
			</div>

			<MediaPickerDialog
				open={pickerOpen}
				onOpenChange={setPickerOpen}
				onSelect={sendSetMedia}
			/>
		</div>
	);
}

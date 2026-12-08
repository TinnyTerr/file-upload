import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import {
	AlertCircle,
	Check,
	Circle,
	Clapperboard,
	Gauge,
	Loader2,
	Maximize,
	Minimize,
	Pause,
	PictureInPicture2,
	Play,
	Repeat,
	RotateCcw,
	RotateCw,
	Settings,
	Subtitles,
	Volume1,
	Volume2,
	VolumeX,
} from "lucide-react";
import * as React from "react";
import { Button } from "../../../components/ui/button";
import { cn } from "../../../lib/cn";

export interface VideoTrack {
	src: string;
	label: string;
	srcLang: string;
	kind?: "captions" | "subtitles";
	default?: boolean;
}

export interface VideoPlayerHandle {
	play: () => Promise<void>;
	pause: () => void;
	seek: (time: number) => void;
	setPlaybackRate: (rate: number) => void;
	getCurrentTime: () => number;
	getDuration: () => number;
	getVideoElement: () => HTMLVideoElement | null;
}

export interface VideoPlayerProps {
	src?: string;
	poster?: string;
	title?: string;
	subtitle?: string;
	tracks?: VideoTrack[];
	autoPlay?: boolean;
	loop?: boolean;
	muted?: boolean;
	preload?: "none" | "metadata" | "auto";
	className?: string;
	/** Optional slot in the top-right overlay (e.g. Watch Together sync badge). */
	headerRight?: React.ReactNode;
	/** Custom empty state when no `src` is provided. */
	emptyState?: React.ReactNode;
	/** Lock playback controls (e.g. non-host viewer mode in Watch Together). */
	disableControls?: boolean;
	/** Fired when the user triggers play or pause. */
	onPlayStateChange?: (playing: boolean, currentTime: number) => void;
	/** Fired when the user seeks via scrubber, skip buttons, or keyboard. */
	onSeek?: (time: number) => void;
	/** Fired when playback speed changes. */
	onRateChange?: (rate: number) => void;
	/** Fired on native timeupdate events. */
	onTimeUpdate?: (currentTime: number, duration: number) => void;
	/** Fired when playback reaches the end. */
	onEnded?: () => void;
}

const PLAYBACK_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;
const HIDE_CONTROLS_DELAY_MS = 2600;
const SKIP_SECONDS = 10;

function formatTime(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
	const total = Math.floor(seconds);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	if (h > 0) {
		return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
	}
	return `${m}:${String(s).padStart(2, "0")}`;
}

function formatAccessibleTime(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds < 0) return "0 seconds";
	const total = Math.floor(seconds);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const parts: string[] = [];
	if (h > 0) parts.push(`${h} ${h === 1 ? "hour" : "hours"}`);
	if (m > 0) parts.push(`${m} ${m === 1 ? "minute" : "minutes"}`);
	if (s > 0 || parts.length === 0) {
		parts.push(`${s} ${s === 1 ? "second" : "seconds"}`);
	}
	return parts.join(" ");
}

function sliderVars(
	value: number,
	min: number,
	max: number,
): React.CSSProperties {
	return {
		"--attr-min": min,
		"--attr-max": max,
		"--control-value": value,
	} as React.CSSProperties;
}

interface FeedbackIndicator {
	id: number;
	label: string;
	icon: "play" | "pause" | "back" | "forward" | "mute" | "unmute";
}

export const VideoPlayer = React.forwardRef<
	VideoPlayerHandle,
	VideoPlayerProps
>(function VideoPlayer(
	{
		src,
		poster,
		title,
		subtitle,
		tracks,
		autoPlay = false,
		loop: initialLoop = false,
		muted: initialMuted = false,
		preload = "metadata",
		className,
		headerRight,
		emptyState,
		disableControls = false,
		onPlayStateChange,
		onSeek,
		onRateChange,
		onTimeUpdate,
		onEnded,
	},
	ref,
) {
	const containerRef = React.useRef<HTMLDivElement>(null);
	const videoRef = React.useRef<HTMLVideoElement>(null);
	const hideTimerRef = React.useRef<number | null>(null);
	const feedbackTimerRef = React.useRef<number | null>(null);
	const scrubId = React.useId();
	const volumeId = React.useId();

	const [containerEl, setContainerEl] = React.useState<HTMLDivElement | null>(
		null,
	);
	const [isPlaying, setIsPlaying] = React.useState(false);
	const [isBuffering, setIsBuffering] = React.useState(false);
	const [hasError, setHasError] = React.useState(false);
	const [currentTime, setCurrentTime] = React.useState(0);
	const [duration, setDuration] = React.useState(0);
	const [bufferedEnd, setBufferedEnd] = React.useState(0);
	const [volume, setVolume] = React.useState(initialMuted ? 0 : 1);
	const [isMuted, setIsMuted] = React.useState(initialMuted);
	const [lastVolume, setLastVolume] = React.useState(1);
	const [playbackRate, setPlaybackRateState] = React.useState(1);
	const [isLooping, setIsLooping] = React.useState(initialLoop);
	const [isFullscreen, setIsFullscreen] = React.useState(false);
	const [isPiP, setIsPiP] = React.useState(false);
	const [showRemaining, setShowRemaining] = React.useState(false);
	const [controlsVisible, setControlsVisible] = React.useState(true);
	const [isScrubbing, setIsScrubbing] = React.useState(false);
	const [menuOpen, setMenuOpen] = React.useState(false);
	const [activeTrackIndex, setActiveTrackIndex] = React.useState<number>(() => {
		if (!tracks?.length) return -1;
		return tracks.findIndex((t) => t.default);
	});
	const [hoverTime, setHoverTime] = React.useState<{
		time: number;
		percent: number;
	} | null>(null);
	const [feedback, setFeedback] = React.useState<FeedbackIndicator | null>(
		null,
	);

	const canPiP =
		typeof document !== "undefined" &&
		Boolean(document.pictureInPictureEnabled);

	const setContainerNode = React.useCallback((node: HTMLDivElement | null) => {
		containerRef.current = node;
		setContainerEl(node);
	}, []);

	const flashFeedback = React.useCallback(
		(icon: FeedbackIndicator["icon"], label: string) => {
			if (feedbackTimerRef.current) {
				window.clearTimeout(feedbackTimerRef.current);
			}
			setFeedback({ id: Date.now(), icon, label });
			feedbackTimerRef.current = window.setTimeout(() => {
				setFeedback(null);
			}, 650);
		},
		[],
	);

	const scheduleHideControls = React.useCallback(() => {
		if (hideTimerRef.current) {
			window.clearTimeout(hideTimerRef.current);
		}
		setControlsVisible(true);
		hideTimerRef.current = window.setTimeout(() => {
			setControlsVisible(false);
		}, HIDE_CONTROLS_DELAY_MS);
	}, []);

	// Reset playback state whenever src changes.
	React.useEffect(() => {
		setIsPlaying(false);
		setIsBuffering(false);
		setHasError(false);
		setCurrentTime(0);
		setDuration(0);
		setBufferedEnd(0);
		setControlsVisible(true);
		if (!src && videoRef.current) {
			videoRef.current.removeAttribute("src");
		}
	}, [src]);

	React.useEffect(() => {
		setIsLooping(initialLoop);
	}, [initialLoop]);

	React.useEffect(() => {
		return () => {
			if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
			if (feedbackTimerRef.current)
				window.clearTimeout(feedbackTimerRef.current);
		};
	}, []);

	// Keep fullscreen state synced with browser events.
	React.useEffect(() => {
		const onFullscreenChange = () => {
			const fsEl =
				document.fullscreenElement ??
				(
					document as Document & {
						webkitFullscreenElement?: Element | null;
					}
				).webkitFullscreenElement;
			setIsFullscreen(Boolean(fsEl && fsEl === containerRef.current));
		};
		document.addEventListener("fullscreenchange", onFullscreenChange);
		document.addEventListener("webkitfullscreenchange", onFullscreenChange);
		return () => {
			document.removeEventListener("fullscreenchange", onFullscreenChange);
			document.removeEventListener(
				"webkitfullscreenchange",
				onFullscreenChange,
			);
		};
	}, []);

	// Keep Picture-in-Picture state synced with native video events.
	React.useEffect(() => {
		const video = videoRef.current;
		if (!video || !src) return;
		const onEnter = () => setIsPiP(true);
		const onLeave = () => setIsPiP(false);
		video.addEventListener("enterpictureinpicture", onEnter);
		video.addEventListener("leavepictureinpicture", onLeave);
		return () => {
			video.removeEventListener("enterpictureinpicture", onEnter);
			video.removeEventListener("leavepictureinpicture", onLeave);
		};
	}, [src]);

	// Sync text tracks when activeTrackIndex or tracks change.
	React.useEffect(() => {
		const video = videoRef.current;
		if (!video || !tracks?.length) return;
		for (let i = 0; i < video.textTracks.length; i++) {
			const track = video.textTracks[i];
			if (track) {
				track.mode = i === activeTrackIndex ? "showing" : "disabled";
			}
		}
	}, [activeTrackIndex, tracks]);

	// Imperative handle for Watch Together synchronization.
	React.useImperativeHandle(
		ref,
		() => ({
			play: async () => {
				const video = videoRef.current;
				if (!video) return;
				await video.play();
			},
			pause: () => {
				videoRef.current?.pause();
			},
			seek: (time: number) => {
				const video = videoRef.current;
				if (!video) return;
				const clamped = Math.max(
					0,
					Math.min(time, video.duration || Number.POSITIVE_INFINITY),
				);
				video.currentTime = clamped;
				setCurrentTime(clamped);
			},
			setPlaybackRate: (rate: number) => {
				const video = videoRef.current;
				if (!video) return;
				video.playbackRate = rate;
				setPlaybackRateState(rate);
			},
			getCurrentTime: () => videoRef.current?.currentTime ?? 0,
			getDuration: () => videoRef.current?.duration ?? 0,
			getVideoElement: () => videoRef.current,
		}),
		[],
	);

	const togglePlay = React.useCallback(async () => {
		const video = videoRef.current;
		if (!video || !src || disableControls) return;
		scheduleHideControls();
		if (video.paused || video.ended) {
			try {
				await video.play();
				flashFeedback("play", "Play");
				onPlayStateChange?.(true, video.currentTime);
			} catch {
				// Autoplay / playback rejection handled gracefully.
			}
		} else {
			video.pause();
			flashFeedback("pause", "Pause");
			onPlayStateChange?.(false, video.currentTime);
		}
	}, [
		src,
		disableControls,
		scheduleHideControls,
		flashFeedback,
		onPlayStateChange,
	]);

	const seekTo = React.useCallback(
		(targetTime: number, showFeedback?: "back" | "forward") => {
			const video = videoRef.current;
			if (!video || !src || disableControls) return;
			const maxTime = Number.isFinite(video.duration) ? video.duration : 0;
			const clamped = Math.max(0, Math.min(targetTime, maxTime));
			video.currentTime = clamped;
			setCurrentTime(clamped);
			onSeek?.(clamped);
			scheduleHideControls();
			if (showFeedback === "back") {
				flashFeedback("back", `-${SKIP_SECONDS}s`);
			} else if (showFeedback === "forward") {
				flashFeedback("forward", `+${SKIP_SECONDS}s`);
			}
		},
		[src, disableControls, onSeek, scheduleHideControls, flashFeedback],
	);

	const applyVolume = React.useCallback((nextVolume: number) => {
		const video = videoRef.current;
		const clamped = Math.max(0, Math.min(1, nextVolume));
		if (video) {
			video.volume = clamped;
			video.muted = clamped === 0;
		}
		setVolume(clamped);
		setIsMuted(clamped === 0);
		if (clamped > 0) setLastVolume(clamped);
	}, []);

	const toggleMute = React.useCallback(() => {
		const video = videoRef.current;
		if (!video) return;
		if (isMuted || volume === 0) {
			const restored = lastVolume > 0 ? lastVolume : 0.7;
			applyVolume(restored);
			flashFeedback("unmute", `${Math.round(restored * 100)}%`);
		} else {
			setLastVolume(volume);
			applyVolume(0);
			flashFeedback("mute", "Muted");
		}
		scheduleHideControls();
	}, [
		isMuted,
		volume,
		lastVolume,
		applyVolume,
		flashFeedback,
		scheduleHideControls,
	]);

	const changeRate = React.useCallback(
		(rate: number) => {
			const video = videoRef.current;
			if (!video || disableControls) return;
			video.playbackRate = rate;
			setPlaybackRateState(rate);
			onRateChange?.(rate);
		},
		[disableControls, onRateChange],
	);

	const toggleFullscreen = React.useCallback(async () => {
		const container = containerRef.current;
		if (!container) return;
		try {
			const fsEl =
				document.fullscreenElement ??
				(
					document as Document & {
						webkitFullscreenElement?: Element | null;
					}
				).webkitFullscreenElement;
			if (!fsEl) {
				if (container.requestFullscreen) {
					await container.requestFullscreen();
				} else {
					const webkitContainer = container as HTMLDivElement & {
						webkitRequestFullscreen?: () => Promise<void>;
					};
					await webkitContainer.webkitRequestFullscreen?.();
				}
			} else if (document.exitFullscreen) {
				await document.exitFullscreen();
			} else {
				const webkitDoc = document as Document & {
					webkitExitFullscreen?: () => Promise<void>;
				};
				await webkitDoc.webkitExitFullscreen?.();
			}
		} catch {
			// Fullscreen request denied or unavailable.
		}
	}, []);

	const togglePiP = React.useCallback(async () => {
		const video = videoRef.current;
		if (!video || !canPiP) return;
		try {
			if (document.pictureInPictureElement) {
				await document.exitPictureInPicture();
			} else {
				await video.requestPictureInPicture();
			}
		} catch {
			// PiP request denied or unavailable.
		}
	}, [canPiP]);

	const toggleCaptions = React.useCallback(() => {
		if (!tracks?.length) return;
		setActiveTrackIndex((prev) => (prev >= 0 ? -1 : 0));
	}, [tracks]);

	const handleRetry = React.useCallback(() => {
		const video = videoRef.current;
		if (!video || !src) return;
		setHasError(false);
		setIsBuffering(true);
		video.load();
	}, [src]);

	const handleKeyDown = React.useCallback(
		(e: React.KeyboardEvent<HTMLDivElement>) => {
			const target = e.target as HTMLElement | null;
			if (
				target &&
				(target.tagName === "INPUT" ||
					target.tagName === "TEXTAREA" ||
					target.isContentEditable)
			) {
				// Let native range inputs handle their own arrow keys.
				if (target.tagName === "INPUT") {
					const inputType = (target as HTMLInputElement).type;
					if (inputType !== "range") return;
					if (
						e.key === "ArrowLeft" ||
						e.key === "ArrowRight" ||
						e.key === "ArrowUp" ||
						e.key === "ArrowDown"
					) {
						return;
					}
				} else {
					return;
				}
			}

			switch (e.key.toLowerCase()) {
				case " ":
				case "k":
					e.preventDefault();
					void togglePlay();
					break;
				case "arrowleft":
					e.preventDefault();
					seekTo((videoRef.current?.currentTime ?? 0) - 5, "back");
					break;
				case "arrowright":
					e.preventDefault();
					seekTo((videoRef.current?.currentTime ?? 0) + 5, "forward");
					break;
				case "j":
					e.preventDefault();
					seekTo((videoRef.current?.currentTime ?? 0) - SKIP_SECONDS, "back");
					break;
				case "l":
					e.preventDefault();
					seekTo(
						(videoRef.current?.currentTime ?? 0) + SKIP_SECONDS,
						"forward",
					);
					break;
				case "arrowup":
					e.preventDefault();
					applyVolume(volume + 0.1);
					scheduleHideControls();
					break;
				case "arrowdown":
					e.preventDefault();
					applyVolume(volume - 0.1);
					scheduleHideControls();
					break;
				case "m":
					e.preventDefault();
					toggleMute();
					break;
				case "f":
					e.preventDefault();
					void toggleFullscreen();
					break;
				case "p":
					if (canPiP) {
						e.preventDefault();
						void togglePiP();
					}
					break;
				case "c":
					if (tracks?.length) {
						e.preventDefault();
						toggleCaptions();
					}
					break;
				default:
					if (e.key >= "0" && e.key <= "9" && duration > 0) {
						e.preventDefault();
						seekTo((Number(e.key) / 10) * duration);
					}
			}
		},
		[
			togglePlay,
			seekTo,
			applyVolume,
			volume,
			scheduleHideControls,
			toggleMute,
			toggleFullscreen,
			canPiP,
			togglePiP,
			tracks,
			toggleCaptions,
			duration,
		],
	);

	const handleScrubMouseMove = React.useCallback(
		(e: React.MouseEvent<HTMLDivElement>) => {
			if (!duration) return;
			const rect = e.currentTarget.getBoundingClientRect();
			const ratio = Math.max(
				0,
				Math.min(1, (e.clientX - rect.left) / rect.width),
			);
			setHoverTime({ time: ratio * duration, percent: ratio * 100 });
		},
		[duration],
	);

	const bufferedPercent =
		duration > 0 ? Math.min(100, (bufferedEnd / duration) * 100) : 0;
	const showControls =
		!isPlaying || controlsVisible || isScrubbing || menuOpen || hasError;
	const hasHeader = Boolean(title || subtitle || headerRight);

	const VolumeIcon =
		isMuted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;

	return (
		<div
			ref={setContainerNode}
			tabIndex={0}
			role="region"
			aria-label={title ? `Video player: ${title}` : "Video player"}
			onKeyDown={handleKeyDown}
			onMouseMove={scheduleHideControls}
			onMouseLeave={() => {
				if (isPlaying && !menuOpen && !isScrubbing) {
					setControlsVisible(false);
				}
			}}
			className={cn(
				"group/player relative aspect-video w-full overflow-hidden rounded-xl border border-border/80 bg-black text-foreground shadow-xl shadow-black/25 outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
				!showControls && isPlaying && "cursor-none",
				isFullscreen && "rounded-none border-0",
				className,
			)}
		>
			{/* Video Surface or Empty State */}
			{src ? (
				<video
					ref={videoRef}
					src={src}
					poster={poster}
					autoPlay={autoPlay}
					loop={isLooping}
					muted={initialMuted}
					preload={preload}
					playsInline
					onClick={() => void togglePlay()}
					onDoubleClick={() => void toggleFullscreen()}
					onPlay={() => {
						setIsPlaying(true);
						setHasError(false);
						scheduleHideControls();
					}}
					onPause={() => {
						setIsPlaying(false);
						setControlsVisible(true);
					}}
					onWaiting={() => setIsBuffering(true)}
					onPlaying={() => setIsBuffering(false)}
					onCanPlay={() => setIsBuffering(false)}
					onLoadedMetadata={(e) => {
						const v = e.currentTarget;
						setDuration(Number.isFinite(v.duration) ? v.duration : 0);
						setVolume(v.muted ? 0 : v.volume);
						setIsMuted(v.muted);
					}}
					onTimeUpdate={(e) => {
						const v = e.currentTarget;
						if (!isScrubbing) {
							setCurrentTime(v.currentTime);
						}
						onTimeUpdate?.(
							v.currentTime,
							Number.isFinite(v.duration) ? v.duration : 0,
						);
					}}
					onProgress={(e) => {
						const v = e.currentTarget;
						if (v.buffered.length > 0) {
							setBufferedEnd(v.buffered.end(v.buffered.length - 1));
						}
					}}
					onRateChange={(e) => {
						setPlaybackRateState(e.currentTarget.playbackRate);
					}}
					onVolumeChange={(e) => {
						const v = e.currentTarget;
						setVolume(v.muted ? 0 : v.volume);
						setIsMuted(v.muted || v.volume === 0);
					}}
					onEnded={() => {
						setIsPlaying(false);
						setControlsVisible(true);
						onEnded?.();
					}}
					onError={() => {
						setIsBuffering(false);
						setIsPlaying(false);
						setHasError(true);
					}}
					className="size-full object-contain"
				>
					{tracks?.map((track) => (
						<track
							key={`${track.srcLang}-${track.src}`}
							src={track.src}
							label={track.label}
							srcLang={track.srcLang}
							kind={track.kind ?? "captions"}
							default={track.default}
						/>
					))}
				</video>
			) : (
				<div className="relative flex size-full flex-col items-center justify-center gap-3 overflow-hidden bg-[oklch(0.14_0.006_205)] p-6 text-center">
					<div
						aria-hidden="true"
						className="pointer-events-none absolute inset-0 opacity-60"
						style={{
							background:
								"radial-gradient(36rem 24rem at 20% 0%, oklch(from var(--brand-from) l c h / 0.12), transparent 65%), radial-gradient(32rem 22rem at 85% 100%, oklch(from var(--brand-to) l c h / 0.1), transparent 65%)",
						}}
					/>
					{emptyState ?? (
						<>
							<div className="relative flex size-14 items-center justify-center rounded-2xl border border-white/10 bg-white/5 text-primary shadow-lg backdrop-blur-md">
								<Clapperboard className="size-6" aria-hidden="true" />
							</div>
							<div className="relative space-y-1">
								<p className="text-sm font-medium text-white/90">
									No video loaded
								</p>
								<p className="text-xs text-white/55">
									Select a video source to start watching
								</p>
							</div>
						</>
					)}
				</div>
			)}

			{/* Top Overlay Header */}
			{hasHeader && (
				<div
					className={cn(
						"pointer-events-none absolute inset-x-0 top-0 z-10 flex items-start justify-between gap-4 bg-gradient-to-b from-black/80 via-black/35 to-transparent px-4 pt-3.5 pb-8 transition-opacity duration-200",
						showControls ? "opacity-100" : "opacity-0",
					)}
				>
					<div className="min-w-0">
						{title && (
							<p className="truncate text-sm font-semibold tracking-tight text-white drop-shadow-sm">
								{title}
							</p>
						)}
						{subtitle && (
							<p className="truncate text-xs text-white/70">{subtitle}</p>
						)}
					</div>
					{headerRight && (
						<div className="pointer-events-auto shrink-0">{headerRight}</div>
					)}
				</div>
			)}

			{/* Center Buffering Spinner */}
			{src && isBuffering && !hasError && (
				<div
					aria-live="polite"
					className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center"
				>
					<div className="flex size-14 items-center justify-center rounded-full border border-white/15 bg-black/60 text-primary shadow-xl backdrop-blur-md">
						<Loader2 className="size-6 animate-spin" aria-hidden="true" />
						<span className="sr-only">Buffering video</span>
					</div>
				</div>
			)}

			{/* Center Error State */}
			{src && hasError && (
				<div
					role="alert"
					className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-black/75 p-6 text-center backdrop-blur-sm"
				>
					<div className="flex size-12 items-center justify-center rounded-full border border-destructive/30 bg-destructive/15 text-destructive">
						<AlertCircle className="size-6" aria-hidden="true" />
					</div>
					<div className="space-y-1">
						<p className="text-sm font-medium text-white">
							Unable to play this video
						</p>
						<p className="text-xs text-white/65">
							The media source failed to load or uses an unsupported format.
						</p>
					</div>
					<Button
						type="button"
						variant="secondary"
						size="sm"
						onClick={handleRetry}
					>
						Try again
					</Button>
				</div>
			)}

			{/* Center Play Trigger (when paused and ready) */}
			{src && !isPlaying && !isBuffering && !hasError && !disableControls && (
				<button
					type="button"
					onClick={() => void togglePlay()}
					aria-label="Play video"
					className="absolute top-1/2 left-1/2 z-10 flex size-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-white/20 bg-primary/90 text-primary-foreground shadow-2xl shadow-primary/30 backdrop-blur-md transition-all duration-200 hover:scale-105 hover:brightness-110 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-black"
				>
					<Play
						className="size-7 translate-x-0.5 fill-current"
						aria-hidden="true"
					/>
				</button>
			)}

			{/* Transient Action Feedback Pill */}
			{feedback && (
				<div
					key={feedback.id}
					aria-hidden="true"
					className="pointer-events-none absolute top-1/2 left-1/2 z-20 flex -translate-x-1/2 -translate-y-1/2 items-center gap-2 rounded-full border border-white/15 bg-black/70 px-4 py-2 text-xs font-medium text-white shadow-xl backdrop-blur-md animate-in fade-in-0 zoom-in-95 duration-150"
				>
					{feedback.icon === "play" && <Play className="size-4 fill-current" />}
					{feedback.icon === "pause" && (
						<Pause className="size-4 fill-current" />
					)}
					{feedback.icon === "back" && <RotateCcw className="size-4" />}
					{feedback.icon === "forward" && <RotateCw className="size-4" />}
					{feedback.icon === "mute" && <VolumeX className="size-4" />}
					{feedback.icon === "unmute" && <Volume2 className="size-4" />}
					<span className="font-mono tabular-nums">{feedback.label}</span>
				</div>
			)}

			{/* Bottom Floating Glass Controls Dock */}
			{src && (
				<div
					className={cn(
						"absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/80 via-black/35 to-transparent px-3 pt-10 pb-3 transition-all duration-200 focus-within:translate-y-0 focus-within:opacity-100",
						showControls
							? "translate-y-0 opacity-100"
							: "pointer-events-none translate-y-2 opacity-0",
					)}
				>
					<div className="rounded-xl border border-white/10 bg-[oklch(0.18_0.006_205/0.84)] px-3 pt-1.5 pb-2 shadow-2xl shadow-black/50 backdrop-blur-xl">
						{/* Timeline Scrubber */}
						<div
							className="relative flex items-center"
							onMouseMove={handleScrubMouseMove}
							onMouseLeave={() => setHoverTime(null)}
						>
							{/* Hover timestamp preview */}
							{hoverTime && (
								<div
									aria-hidden="true"
									style={{
										left: `clamp(2rem, ${hoverTime.percent}%, calc(100% - 2rem))`,
									}}
									className="pointer-events-none absolute -top-8 -translate-x-1/2 rounded-md border border-white/15 bg-popover/95 px-2 py-0.5 font-mono text-[11px] text-popover-foreground tabular-nums shadow-lg backdrop-blur-md"
								>
									{formatTime(hoverTime.time)}
								</div>
							)}

							{/* Buffered bar behind the range track */}
							<div
								aria-hidden="true"
								className="pointer-events-none absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 overflow-hidden rounded-full"
							>
								<div
									className="h-full rounded-full bg-white/20 transition-[width] duration-200"
									style={{ width: `${bufferedPercent}%` }}
								/>
							</div>

							<label htmlFor={scrubId} className="sr-only">
								Seek timeline
							</label>
							<input
								id={scrubId}
								type="range"
								min={0}
								max={duration || 100}
								step={0.1}
								value={Math.min(currentTime, duration || 100)}
								disabled={disableControls || duration === 0}
								aria-valuetext={`${formatAccessibleTime(currentTime)} of ${formatAccessibleTime(duration)}`}
								style={sliderVars(
									Math.min(currentTime, duration || 100),
									0,
									duration || 100,
								)}
								onPointerDown={() => setIsScrubbing(true)}
								onPointerUp={() => setIsScrubbing(false)}
								onChange={(e) => {
									const next = Number(e.target.value);
									seekTo(next);
								}}
								className="video-range relative z-10"
							/>
						</div>

						{/* Action Controls Row */}
						<div className="mt-0.5 flex items-center justify-between gap-2">
							{/* Left Controls */}
							<div className="flex min-w-0 items-center gap-1">
								<ControlButton
									label={isPlaying ? "Pause (K)" : "Play (K)"}
									onClick={() => void togglePlay()}
									disabled={disableControls}
								>
									{isPlaying ? (
										<Pause className="size-4 fill-current" aria-hidden="true" />
									) : (
										<Play
											className="size-4 translate-x-[1px] fill-current"
											aria-hidden="true"
										/>
									)}
								</ControlButton>

								<ControlButton
									label={`Rewind ${SKIP_SECONDS} seconds (J)`}
									onClick={() => seekTo(currentTime - SKIP_SECONDS, "back")}
									disabled={disableControls}
									className="hidden sm:inline-flex"
								>
									<RotateCcw className="size-4" aria-hidden="true" />
								</ControlButton>

								<ControlButton
									label={`Forward ${SKIP_SECONDS} seconds (L)`}
									onClick={() => seekTo(currentTime + SKIP_SECONDS, "forward")}
									disabled={disableControls}
									className="hidden sm:inline-flex"
								>
									<RotateCw className="size-4" aria-hidden="true" />
								</ControlButton>

								{/* Volume Group */}
								<div className="flex items-center gap-1.5 pl-0.5">
									<ControlButton
										label={isMuted ? "Unmute (M)" : "Mute (M)"}
										pressed={isMuted}
										onClick={toggleMute}
									>
										<VolumeIcon className="size-4" aria-hidden="true" />
									</ControlButton>
									<div className="hidden w-20 items-center xs:flex sm:flex">
										<label htmlFor={volumeId} className="sr-only">
											Volume
										</label>
										<input
											id={volumeId}
											type="range"
											min={0}
											max={1}
											step={0.02}
											value={isMuted ? 0 : volume}
											aria-valuetext={`${Math.round((isMuted ? 0 : volume) * 100)}%`}
											style={sliderVars(isMuted ? 0 : volume, 0, 1)}
											onChange={(e) => applyVolume(Number(e.target.value))}
											className="video-range [--slider-thumb-size:0.75rem]"
										/>
									</div>
								</div>

								{/* Time Display */}
								<button
									type="button"
									onClick={() => setShowRemaining((prev) => !prev)}
									aria-label={
										showRemaining
											? "Showing remaining time, click to show elapsed time"
											: "Showing elapsed time, click to show remaining time"
									}
									className="ml-1 rounded-md px-2 py-1 font-mono text-xs text-white/85 tabular-nums transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
								>
									{showRemaining
										? `-${formatTime(Math.max(0, duration - currentTime))}`
										: formatTime(currentTime)}
									<span className="mx-1 text-white/40">/</span>
									<span className="text-white/65">{formatTime(duration)}</span>
								</button>
							</div>

							{/* Right Controls */}
							<div className="flex shrink-0 items-center gap-1">
								{playbackRate !== 1 && (
									<span className="hidden rounded-full bg-primary/20 px-2 py-0.5 font-mono text-[11px] font-medium text-primary tabular-nums sm:inline-flex">
										{playbackRate}x
									</span>
								)}

								{tracks && tracks.length > 0 && (
									<ControlButton
										label={
											activeTrackIndex >= 0
												? "Disable captions (C)"
												: "Enable captions (C)"
										}
										pressed={activeTrackIndex >= 0}
										onClick={toggleCaptions}
									>
										<Subtitles
											className={cn(
												"size-4",
												activeTrackIndex >= 0 && "text-primary",
											)}
											aria-hidden="true"
										/>
									</ControlButton>
								)}

								{/* Settings Menu (portaled into player container so it works in fullscreen) */}
								<DropdownMenuPrimitive.Root
									open={menuOpen}
									onOpenChange={setMenuOpen}
								>
									<DropdownMenuPrimitive.Trigger asChild>
										<button
											type="button"
											aria-label="Playback settings"
											className={cn(
												"inline-flex size-8 items-center justify-center rounded-lg text-white/85 transition-colors hover:bg-white/12 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
												menuOpen && "bg-white/15 text-white",
											)}
										>
											<Settings className="size-4" aria-hidden="true" />
										</button>
									</DropdownMenuPrimitive.Trigger>
									<DropdownMenuPrimitive.Portal container={containerEl}>
										<DropdownMenuPrimitive.Content
											side="top"
											align="end"
											sideOffset={12}
											className="z-50 min-w-[11.5rem] overflow-hidden rounded-lg border border-border bg-popover/95 p-1 text-popover-foreground shadow-xl shadow-black/40 backdrop-blur-xl data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95"
										>
											<div className="flex items-center gap-1.5 px-2 py-1.5 text-xs font-semibold text-muted-foreground">
												<Gauge className="size-3.5" aria-hidden="true" />
												Playback speed
											</div>
											<DropdownMenuPrimitive.RadioGroup
												value={String(playbackRate)}
												onValueChange={(val) => changeRate(Number(val))}
											>
												{PLAYBACK_RATES.map((rate) => (
													<DropdownMenuPrimitive.RadioItem
														key={rate}
														value={String(rate)}
														disabled={disableControls}
														className="relative flex cursor-pointer items-center rounded-md py-1.5 pr-2 pl-7 text-xs outline-none transition-colors select-none focus:bg-secondary data-[disabled]:pointer-events-none data-[disabled]:opacity-50"
													>
														<span className="absolute left-2 flex size-3.5 items-center justify-center">
															<DropdownMenuPrimitive.ItemIndicator>
																<Circle className="size-2 fill-primary text-primary" />
															</DropdownMenuPrimitive.ItemIndicator>
														</span>
														<span className="font-mono tabular-nums">
															{rate === 1 ? "Normal (1x)" : `${rate}x`}
														</span>
													</DropdownMenuPrimitive.RadioItem>
												))}
											</DropdownMenuPrimitive.RadioGroup>

											<DropdownMenuPrimitive.Separator className="-mx-1 my-1 h-px bg-border" />

											<DropdownMenuPrimitive.CheckboxItem
												checked={isLooping}
												onCheckedChange={(checked) =>
													setIsLooping(Boolean(checked))
												}
												disabled={disableControls}
												className="relative flex cursor-pointer items-center gap-2 rounded-md py-1.5 pr-2 pl-7 text-xs outline-none transition-colors select-none focus:bg-secondary data-[disabled]:pointer-events-none data-[disabled]:opacity-50"
											>
												<span className="absolute left-2 flex size-3.5 items-center justify-center">
													<DropdownMenuPrimitive.ItemIndicator>
														<Check className="size-3.5 text-primary" />
													</DropdownMenuPrimitive.ItemIndicator>
												</span>
												<Repeat
													className="size-3.5 text-muted-foreground"
													aria-hidden="true"
												/>
												Loop video
											</DropdownMenuPrimitive.CheckboxItem>

											{tracks && tracks.length > 0 && (
												<>
													<DropdownMenuPrimitive.Separator className="-mx-1 my-1 h-px bg-border" />
													<div className="flex items-center gap-1.5 px-2 py-1.5 text-xs font-semibold text-muted-foreground">
														<Subtitles
															className="size-3.5"
															aria-hidden="true"
														/>
														Captions
													</div>
													<DropdownMenuPrimitive.RadioGroup
														value={String(activeTrackIndex)}
														onValueChange={(val) =>
															setActiveTrackIndex(Number(val))
														}
													>
														<DropdownMenuPrimitive.RadioItem
															value="-1"
															className="relative flex cursor-pointer items-center rounded-md py-1.5 pr-2 pl-7 text-xs outline-none transition-colors select-none focus:bg-secondary"
														>
															<span className="absolute left-2 flex size-3.5 items-center justify-center">
																<DropdownMenuPrimitive.ItemIndicator>
																	<Circle className="size-2 fill-primary text-primary" />
																</DropdownMenuPrimitive.ItemIndicator>
															</span>
															Off
														</DropdownMenuPrimitive.RadioItem>
														{tracks.map((track, idx) => (
															<DropdownMenuPrimitive.RadioItem
																key={`${track.srcLang}-${track.src}`}
																value={String(idx)}
																className="relative flex cursor-pointer items-center rounded-md py-1.5 pr-2 pl-7 text-xs outline-none transition-colors select-none focus:bg-secondary"
															>
																<span className="absolute left-2 flex size-3.5 items-center justify-center">
																	<DropdownMenuPrimitive.ItemIndicator>
																		<Circle className="size-2 fill-primary text-primary" />
																	</DropdownMenuPrimitive.ItemIndicator>
																</span>
																{track.label}
															</DropdownMenuPrimitive.RadioItem>
														))}
													</DropdownMenuPrimitive.RadioGroup>
												</>
											)}
										</DropdownMenuPrimitive.Content>
									</DropdownMenuPrimitive.Portal>
								</DropdownMenuPrimitive.Root>

								{canPiP && (
									<ControlButton
										label={
											isPiP
												? "Exit picture-in-picture (P)"
												: "Picture-in-picture (P)"
										}
										pressed={isPiP}
										onClick={() => void togglePiP()}
										className="hidden sm:inline-flex"
									>
										<PictureInPicture2
											className={cn("size-4", isPiP && "text-primary")}
											aria-hidden="true"
										/>
									</ControlButton>
								)}

								<ControlButton
									label={
										isFullscreen ? "Exit fullscreen (F)" : "Fullscreen (F)"
									}
									pressed={isFullscreen}
									onClick={() => void toggleFullscreen()}
								>
									{isFullscreen ? (
										<Minimize className="size-4" aria-hidden="true" />
									) : (
										<Maximize className="size-4" aria-hidden="true" />
									)}
								</ControlButton>
							</div>
						</div>
					</div>
				</div>
			)}
		</div>
	);
});

interface ControlButtonProps {
	label: string;
	pressed?: boolean;
	disabled?: boolean;
	className?: string;
	onClick: () => void;
	children: React.ReactNode;
}

function ControlButton({
	label,
	pressed,
	disabled,
	className,
	onClick,
	children,
}: ControlButtonProps) {
	return (
		<button
			type="button"
			aria-label={label}
			aria-pressed={pressed}
			disabled={disabled}
			onClick={onClick}
			title={label}
			className={cn(
				"inline-flex size-8 items-center justify-center rounded-lg text-white/85 transition-colors hover:bg-white/12 hover:text-white active:scale-95 disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
				className,
			)}
		>
			{children}
		</button>
	);
}

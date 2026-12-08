import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type {
	WatchChatMessage,
	WatchConnectionStatus,
	WatchControlMode,
	WatchMediaInput,
	WatchPlaybackState,
	WatchRoomSnapshot,
	WatchServerMessage,
} from "../types";

const RETRY_BASE_MS = 1500;
const RETRY_MAX_MS = 10_000;
const PING_INTERVAL_MS = 20_000;
const ROOM_NOT_FOUND_CLOSE_CODE = 4004;

export interface UseWatchRoomOptions {
	/** Optional display name for unauthenticated guests. */
	guestName?: string;
	/** Called whenever the server pushes a new authoritative playback state
	 * (on initial join, play/pause/seek/rate, media change, or resync). */
	onPlaybackSync?: (
		playback: WatchPlaybackState,
		meta: {
			action: "init" | "play" | "pause" | "seek" | "rate" | "sync" | "media";
			actorUsername?: string;
			clockOffsetMs: number;
		},
	) => void;
}

export interface UseWatchRoomResult {
	status: WatchConnectionStatus;
	errorMessage: string | null;
	room: WatchRoomSnapshot | null;
	chat: WatchChatMessage[];
	selfClientId: string | null;
	/** Estimated `serverTime - clientTime` in ms for drift-free sync. */
	clockOffsetMs: number;
	/** Computes the authoritative live playback time (seconds) right now. */
	computeTargetTime: (playback: WatchPlaybackState) => number;
	sendPlay: (position: number) => void;
	sendPause: (position: number) => void;
	sendSeek: (position: number) => void;
	sendRate: (playbackRate: number, position: number) => void;
	sendSetMedia: (media: WatchMediaInput) => void;
	sendSetControlMode: (controlMode: WatchControlMode) => void;
	sendTransferHost: (targetUserId: number) => void;
	sendChat: (text: string) => void;
	requestSync: () => void;
}

export function useWatchRoom(
	code: string | null,
	options: UseWatchRoomOptions = {},
): UseWatchRoomResult {
	const [status, setStatus] = useState<WatchConnectionStatus>(
		code ? "connecting" : "idle",
	);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [room, setRoom] = useState<WatchRoomSnapshot | null>(null);
	const [chat, setChat] = useState<WatchChatMessage[]>([]);
	const [selfClientId, setSelfClientId] = useState<string | null>(null);
	const [clockOffsetMs, setClockOffsetMs] = useState(0);

	const wsRef = useRef<WebSocket | null>(null);
	const clockOffsetRef = useRef(0);
	const onPlaybackSyncRef = useRef(options.onPlaybackSync);
	onPlaybackSyncRef.current = options.onPlaybackSync;

	const sendRaw = useCallback((payload: unknown) => {
		const ws = wsRef.current;
		if (ws && ws.readyState === WebSocket.OPEN) {
			ws.send(JSON.stringify(payload));
		}
	}, []);

	const computeTargetTime = useCallback((playback: WatchPlaybackState) => {
		if (!playback.playing) return playback.position;
		const serverNow = Date.now() + clockOffsetRef.current;
		const elapsedSec = Math.max(0, (serverNow - playback.updatedAt) / 1000);
		return playback.position + elapsedSec * playback.playbackRate;
	}, []);

	useEffect(() => {
		if (!code) {
			setStatus("idle");
			setRoom(null);
			setChat([]);
			setSelfClientId(null);
			setErrorMessage(null);
			return;
		}

		let cancelled = false;
		let retryTimer: ReturnType<typeof setTimeout> | null = null;
		let pingTimer: ReturnType<typeof setInterval> | null = null;
		let retryAttempt = 0;

		const clearTimers = () => {
			if (retryTimer) {
				clearTimeout(retryTimer);
				retryTimer = null;
			}
			if (pingTimer) {
				clearInterval(pingTimer);
				pingTimer = null;
			}
		};

		const connect = () => {
			if (cancelled) return;
			setStatus((prev) => (prev === "reconnecting" ? prev : "connecting"));
			setErrorMessage(null);

			const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
			const params = new URLSearchParams({ code });
			if (options.guestName?.trim()) {
				params.set("name", options.guestName.trim());
			}
			const ws = new WebSocket(
				`${proto}//${window.location.host}/api/ws/w2g?${params.toString()}`,
			);
			wsRef.current = ws;

			ws.onopen = () => {
				if (cancelled) return;
				retryAttempt = 0;
				ws.send(JSON.stringify({ type: "ping", clientTime: Date.now() }));
				pingTimer = setInterval(() => {
					if (ws.readyState === WebSocket.OPEN) {
						ws.send(JSON.stringify({ type: "ping", clientTime: Date.now() }));
					}
				}, PING_INTERVAL_MS);
			};

			ws.onmessage = (ev) => {
				if (cancelled) return;
				let msg: WatchServerMessage;
				try {
					msg = JSON.parse(String(ev.data)) as WatchServerMessage;
				} catch {
					return;
				}

				switch (msg.type) {
					case "pong": {
						const now = Date.now();
						const rtt = Math.max(0, now - msg.clientTime);
						const offset = msg.serverTime - (msg.clientTime + rtt / 2);
						clockOffsetRef.current = offset;
						setClockOffsetMs(offset);
						break;
					}

					case "room_state": {
						setStatus("connected");
						setSelfClientId(msg.selfClientId);
						setRoom(msg.room);
						setChat(msg.chat);
						onPlaybackSyncRef.current?.(msg.room.playback, {
							action: "init",
							clockOffsetMs: clockOffsetRef.current,
						});
						break;
					}

					case "playback_update": {
						setRoom((prev) =>
							prev ? { ...prev, playback: msg.playback } : prev,
						);
						onPlaybackSyncRef.current?.(msg.playback, {
							action: msg.action,
							actorUsername: msg.actorUsername,
							clockOffsetMs: clockOffsetRef.current,
						});
						break;
					}

					case "media_update": {
						setRoom((prev) =>
							prev
								? {
										...prev,
										media: msg.media,
										playback: msg.playback,
									}
								: prev,
						);
						onPlaybackSyncRef.current?.(msg.playback, {
							action: "media",
							actorUsername: msg.actorUsername,
							clockOffsetMs: clockOffsetRef.current,
						});
						break;
					}

					case "participants_update": {
						setRoom((prev) =>
							prev
								? {
										...prev,
										hostUserId: msg.hostUserId,
										participants: msg.participants,
									}
								: prev,
						);
						break;
					}

					case "chat_message": {
						setChat((prev) => {
							if (prev.some((m) => m.id === msg.message.id)) return prev;
							const next = [...prev, msg.message];
							return next.length > 100 ? next.slice(-100) : next;
						});
						break;
					}

					case "error": {
						if (msg.code === "room_not_found") {
							setStatus("not_found");
							setErrorMessage(msg.message);
						} else {
							toast.error(msg.message);
						}
						break;
					}
				}
			};

			ws.onclose = (ev) => {
				if (pingTimer) {
					clearInterval(pingTimer);
					pingTimer = null;
				}
				if (wsRef.current === ws) {
					wsRef.current = null;
				}
				if (cancelled) return;
				if (ev.code === ROOM_NOT_FOUND_CLOSE_CODE) {
					setStatus("not_found");
					setErrorMessage("This watch room does not exist or has expired.");
					return;
				}
				setStatus("reconnecting");
				const delay = Math.min(
					RETRY_MAX_MS,
					RETRY_BASE_MS * 1.5 ** retryAttempt,
				);
				retryAttempt += 1;
				retryTimer = setTimeout(connect, delay);
			};

			ws.onerror = () => {
				// `onclose` always follows and handles reconnection or error state.
			};
		};

		connect();

		return () => {
			cancelled = true;
			clearTimers();
			const ws = wsRef.current;
			wsRef.current = null;
			if (ws && ws.readyState !== WebSocket.CLOSED) {
				ws.close(1000, "leaving room");
			}
		};
	}, [code, options.guestName]);

	return {
		status,
		errorMessage,
		room,
		chat,
		selfClientId,
		clockOffsetMs,
		computeTargetTime,
		sendPlay: useCallback(
			(position: number) => sendRaw({ type: "play", position }),
			[sendRaw],
		),
		sendPause: useCallback(
			(position: number) => sendRaw({ type: "pause", position }),
			[sendRaw],
		),
		sendSeek: useCallback(
			(position: number) => sendRaw({ type: "seek", position }),
			[sendRaw],
		),
		sendRate: useCallback(
			(playbackRate: number, position: number) =>
				sendRaw({ type: "rate", playbackRate, position }),
			[sendRaw],
		),
		sendSetMedia: useCallback(
			(media: WatchMediaInput) => sendRaw({ type: "set_media", media }),
			[sendRaw],
		),
		sendSetControlMode: useCallback(
			(controlMode: WatchControlMode) =>
				sendRaw({ type: "set_control_mode", controlMode }),
			[sendRaw],
		),
		sendTransferHost: useCallback(
			(targetUserId: number) =>
				sendRaw({ type: "transfer_host", targetUserId }),
			[sendRaw],
		),
		sendChat: useCallback(
			(text: string) => sendRaw({ type: "chat", text }),
			[sendRaw],
		),
		requestSync: useCallback(
			() => sendRaw({ type: "request_sync" }),
			[sendRaw],
		),
	};
}

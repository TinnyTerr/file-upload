import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import type { WebSocket } from "ws";
import type { AppState } from "../appState.ts";
import { getMasterKey } from "../config.ts";
import { resolveFileEncryption } from "../crypto/effectiveEncryption.ts";
import { openBox } from "../crypto/secretbox.ts";
import {
	type DirectoryRow,
	type FileRow,
	nowIso,
	type UserRow,
} from "../db/rows.ts";
import { newSlug } from "../links.ts";
import { getLogger } from "../logging.ts";
import { ensurePermissions } from "../permissions.ts";
import {
	type MediaCodecProfile,
	probeMediaCodecs,
} from "../storage/codecProbe.ts";
import { safeJoin, storageRoot } from "../storage/paths.ts";
import {
	ensureBlobAvailable,
	isDirectlyStreamable,
} from "../storage/streaming.ts";
import {
	isFfmpegAvailable,
	type OptimizeMode,
	optimizeMediaForNetwork,
} from "./networkOptimize.ts";

const log = getLogger("app.watch");

const MAX_CHAT_HISTORY = 60;
const MAX_CHAT_LENGTH = 500;
const MAX_RAW_MESSAGE_BYTES = 16 * 1024;
/** Rooms are UUIDv7-addressed and may stay open across long viewing sessions. */
const DEFAULT_EMPTY_TTL_MS = 24 * 60 * 60 * 1000;

export type WatchControlMode = "host" | "everyone";

export interface WatchMedia {
	kind: "library" | "file" | "url";
	src: string;
	downloadUrl?: string | null;
	title: string;
	fileId?: number;
	shareSlug?: string;
	collectionSlug?: string;
	collectionTitle?: string;
	contentType?: string;
	durationSeconds?: number | null;
	sizeBytes?: number | null;
	sha256?: string | null;
	codecs?: MediaCodecProfile | null;
	seekable: boolean;
	optimized?: boolean;
	optimizeMode?: OptimizeMode;
}

export interface WatchPlaybackState {
	playing: boolean;
	/** Playback position in seconds as of `updatedAt`. */
	position: number;
	playbackRate: number;
	/** Server wall-clock timestamp (ms since epoch) when `position` was anchored. */
	updatedAt: number;
}

export interface WatchParticipantInfo {
	clientId: string;
	userId: number | null;
	username: string;
	hasAvatar: boolean;
	isHost: boolean;
	isGuest: boolean;
}

export interface WatchChatMessage {
	id: string;
	kind: "chat" | "system";
	userId?: number | null;
	username?: string;
	hasAvatar?: boolean;
	text: string;
	timestamp: number;
}

export interface WatchRoomSummary {
	code: string;
	hostUsername: string;
	mediaTitle: string | null;
	playing: boolean;
	participantCount: number;
	controlMode: WatchControlMode;
	createdAt: number;
}

export interface WatchRoomSnapshot {
	code: string;
	hostUserId: number;
	controlMode: WatchControlMode;
	media: WatchMedia | null;
	playback: WatchPlaybackState;
	participants: WatchParticipantInfo[];
}

interface WatchParticipant {
	clientId: string;
	userId: number | null;
	username: string;
	hasAvatar: boolean;
	isGuest: boolean;
	joinedAt: number;
	ws: WebSocket;
}

export interface WatchRoom {
	code: string;
	hostUserId: number;
	hostUsername: string;
	controlMode: WatchControlMode;
	media: WatchMedia | null;
	/** Local path of the cached FFmpeg network-optimized MP4 for the current media, if any. */
	optimizedFilePath: string | null;
	playback: WatchPlaybackState;
	participants: Map<string, WatchParticipant>;
	chat: WatchChatMessage[];
	createdAt: number;
	emptyTimer: ReturnType<typeof setTimeout> | null;
}

interface BlobWatchRow {
	media_duration_seconds: number | null;
	sha256: string | null;
}

export function normalizeRoomCode(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-]/g, "")
		.slice(0, 64);
}

function hasUserAvatar(user: Pick<UserRow, "avatar_data">): boolean {
	return Boolean(user.avatar_data && user.avatar_data.length > 0);
}

function clampPosition(value: unknown, fallback = 0): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(0, value);
}

function clampRate(value: unknown, fallback = 1): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(2, Math.max(0.25, value));
}

function sendJson(ws: WebSocket, payload: unknown): void {
	if (ws.readyState === ws.OPEN) {
		ws.send(JSON.stringify(payload));
	}
}

function isPlayableContentType(ct: string): boolean {
	return ct.startsWith("video/") || ct.startsWith("audio/");
}

function canUserWatchLibraryDir(
	state: AppState,
	dir: DirectoryRow,
	user: UserRow | null,
): boolean {
	if (!dir.is_library) return false;
	if (dir.library_visibility === "public") return true;
	if (!user) return false;
	if (user.role === "master" || dir.owner_id === user.id) return true;
	const perm = ensurePermissions(state.db, user.id, {
		master: user.role === "master",
	});
	return !!perm.can_watch_media;
}

function sanitizeGuestName(
	raw: string | undefined,
	fallbackId: string,
): string {
	let stripped = "";
	for (const ch of raw ?? "") {
		const code = ch.charCodeAt(0);
		if (code >= 0x20 && code !== 0x7f) stripped += ch;
	}
	const cleaned = stripped.trim().slice(0, 24);
	return cleaned || `Guest-${fallbackId.slice(0, 4).toUpperCase()}`;
}

export class WatchRoomManager {
	private readonly rooms = new Map<string, WatchRoom>();
	private readonly emptyTtlMs: number;

	constructor(opts: { emptyTtlMs?: number } = {}) {
		this.emptyTtlMs = opts.emptyTtlMs ?? DEFAULT_EMPTY_TTL_MS;
	}

	createRoom(
		host: UserRow,
		opts: { controlMode?: WatchControlMode } = {},
	): WatchRoom {
		let code = Bun.randomUUIDv7();
		while (this.rooms.has(code)) {
			code = Bun.randomUUIDv7();
		}
		const now = Date.now();
		const room: WatchRoom = {
			code,
			hostUserId: host.id,
			hostUsername: host.username,
			controlMode: opts.controlMode === "everyone" ? "everyone" : "host",
			media: null,
			optimizedFilePath: null,
			playback: {
				playing: false,
				position: 0,
				playbackRate: 1,
				updatedAt: now,
			},
			participants: new Map(),
			chat: [],
			createdAt: now,
			emptyTimer: null,
		};
		this.rooms.set(code, room);
		this.scheduleEmptyCleanup(room);
		log.info(`w2g room created code=${code} host=${host.username}`);
		return room;
	}

	getRoom(rawCode: string): WatchRoom | undefined {
		const code = normalizeRoomCode(rawCode);
		if (!code) return undefined;
		return this.rooms.get(code);
	}

	/** Checks whether an active room code currently authorizes streaming `fileId`. */
	authorizesLibraryFile(rawCode: string, fileId: number): WatchRoom | null {
		const room = this.getRoom(rawCode);
		if (!room?.media) return null;
		if (room.media.kind !== "library" || room.media.fileId !== fileId) {
			return null;
		}
		return room;
	}

	listRooms(): WatchRoomSummary[] {
		const out: WatchRoomSummary[] = [];
		for (const room of this.rooms.values()) {
			out.push({
				code: room.code,
				hostUsername: room.hostUsername,
				mediaTitle: room.media?.title ?? null,
				playing: room.playback.playing,
				participantCount: this.participantList(room).length,
				controlMode: room.controlMode,
				createdAt: room.createdAt,
			});
		}
		return out.sort(
			(a, b) =>
				b.participantCount - a.participantCount || b.createdAt - a.createdAt,
		);
	}

	/** Computes the room's current playback position anchored at `now`. */
	livePlayback(room: WatchRoom, now = Date.now()): WatchPlaybackState {
		if (!room.playback.playing) {
			return { ...room.playback };
		}
		const elapsedSec = Math.max(0, (now - room.playback.updatedAt) / 1000);
		return {
			playing: true,
			position:
				room.playback.position + elapsedSec * room.playback.playbackRate,
			playbackRate: room.playback.playbackRate,
			updatedAt: now,
		};
	}

	snapshot(room: WatchRoom): WatchRoomSnapshot {
		return {
			code: room.code,
			hostUserId: room.hostUserId,
			controlMode: room.controlMode,
			media: room.media,
			playback: { ...room.playback },
			participants: this.participantList(room),
		};
	}

	private participantList(room: WatchRoom): WatchParticipantInfo[] {
		// Deduplicate multiple tabs of the same signed-in user while keeping
		// each guest connection distinct.
		const deduped: WatchParticipant[] = [];
		const byUser = new Map<number, WatchParticipant>();
		for (const p of room.participants.values()) {
			if (p.userId === null) {
				deduped.push(p);
				continue;
			}
			const existing = byUser.get(p.userId);
			if (!existing || p.joinedAt < existing.joinedAt) {
				byUser.set(p.userId, p);
			}
		}
		deduped.push(...byUser.values());
		return deduped
			.sort((a, b) => {
				const aHost = a.userId !== null && a.userId === room.hostUserId;
				const bHost = b.userId !== null && b.userId === room.hostUserId;
				if (aHost && !bHost) return -1;
				if (bHost && !aHost) return 1;
				return a.joinedAt - b.joinedAt;
			})
			.map((p) => ({
				clientId: p.clientId,
				userId: p.userId,
				username: p.username,
				hasAvatar: p.hasAvatar,
				isHost: p.userId !== null && p.userId === room.hostUserId,
				isGuest: p.isGuest,
			}));
	}

	private canControl(room: WatchRoom, participant: WatchParticipant): boolean {
		if (room.controlMode === "everyone") return true;
		return (
			participant.userId !== null && participant.userId === room.hostUserId
		);
	}

	private broadcast(
		room: WatchRoom,
		payload: unknown,
		exceptClientId?: string,
	): void {
		const serialized = JSON.stringify(payload);
		for (const [id, p] of room.participants) {
			if (exceptClientId && id === exceptClientId) continue;
			if (p.ws.readyState === p.ws.OPEN) {
				p.ws.send(serialized);
			}
		}
	}

	private pushChat(room: WatchRoom, msg: WatchChatMessage): void {
		room.chat.push(msg);
		if (room.chat.length > MAX_CHAT_HISTORY) {
			room.chat.splice(0, room.chat.length - MAX_CHAT_HISTORY);
		}
		this.broadcast(room, { type: "chat_message", message: msg });
	}

	private pushSystem(room: WatchRoom, text: string): void {
		this.pushChat(room, {
			id: randomBytes(6).toString("hex"),
			kind: "system",
			text,
			timestamp: Date.now(),
		});
	}

	private scheduleEmptyCleanup(room: WatchRoom): void {
		if (room.emptyTimer) clearTimeout(room.emptyTimer);
		room.emptyTimer = setTimeout(() => {
			if (room.participants.size === 0) {
				this.rooms.delete(room.code);
				log.info(`w2g room expired code=${room.code}`);
			}
		}, this.emptyTtlMs);
		room.emptyTimer.unref();
	}

	attachClient(
		room: WatchRoom,
		user: UserRow | null,
		ws: WebSocket,
		state: AppState,
		opts: { guestName?: string } = {},
	): string {
		if (room.emptyTimer) {
			clearTimeout(room.emptyTimer);
			room.emptyTimer = null;
		}
		const clientId = randomBytes(8).toString("hex");
		const alreadyPresent =
			user !== null &&
			[...room.participants.values()].some((p) => p.userId === user.id);

		const username = user
			? user.username
			: sanitizeGuestName(opts.guestName, clientId);

		const participant: WatchParticipant = {
			clientId,
			userId: user ? user.id : null,
			username,
			hasAvatar: user ? hasUserAvatar(user) : false,
			isGuest: user === null,
			joinedAt: Date.now(),
			ws,
		};
		room.participants.set(clientId, participant);

		// Send initial full state to the joining client.
		sendJson(ws, {
			type: "room_state",
			serverTime: Date.now(),
			selfClientId: clientId,
			room: this.snapshot(room),
			chat: room.chat,
		});

		// Notify everyone of updated roster.
		this.broadcast(room, {
			type: "participants_update",
			hostUserId: room.hostUserId,
			participants: this.participantList(room),
		});

		if (!alreadyPresent) {
			this.pushSystem(room, `${username} joined the room`);
		}

		ws.on("message", (raw) => {
			void this.handleMessage(room, clientId, user, raw, state).catch((err) => {
				log.warning(
					`w2g message error room=${room.code}: ${err instanceof Error ? err.message : String(err)}`,
				);
			});
		});

		const cleanup = () => {
			this.detachClient(room, clientId);
		};
		ws.on("close", cleanup);
		ws.on("error", cleanup);

		return clientId;
	}

	private detachClient(room: WatchRoom, clientId: string): void {
		const leaving = room.participants.get(clientId);
		if (!leaving) return;
		room.participants.delete(clientId);

		const stillHasTab =
			leaving.userId !== null &&
			[...room.participants.values()].some((p) => p.userId === leaving.userId);

		if (room.participants.size === 0) {
			if (room.playback.playing) {
				const live = this.livePlayback(room);
				room.playback = {
					...live,
					playing: false,
					updatedAt: Date.now(),
				};
			}
			this.scheduleEmptyCleanup(room);
			return;
		}

		let hostChanged = false;
		if (
			leaving.userId !== null &&
			!stillHasTab &&
			room.hostUserId === leaving.userId
		) {
			// Only promote an authenticated participant to host; if only guests
			// remain, keep the room's hostUserId so guests can continue watching.
			const nextHost = [...room.participants.values()]
				.filter((p) => p.userId !== null)
				.sort((a, b) => a.joinedAt - b.joinedAt)[0];
			if (nextHost && nextHost.userId !== null) {
				room.hostUserId = nextHost.userId;
				room.hostUsername = nextHost.username;
				hostChanged = true;
			}
		}

		this.broadcast(room, {
			type: "participants_update",
			hostUserId: room.hostUserId,
			participants: this.participantList(room),
		});

		if (!stillHasTab) {
			this.pushSystem(room, `${leaving.username} left the room`);
			if (hostChanged) {
				this.pushSystem(room, `${room.hostUsername} is now the host`);
			}
		}
	}

	private async handleMessage(
		room: WatchRoom,
		clientId: string,
		user: UserRow | null,
		raw: unknown,
		state: AppState,
	): Promise<void> {
		const participant = room.participants.get(clientId);
		if (!participant) return;

		const text =
			typeof raw === "string"
				? raw
				: Buffer.isBuffer(raw)
					? raw.toString("utf-8")
					: Array.isArray(raw)
						? Buffer.concat(raw).toString("utf-8")
						: raw instanceof ArrayBuffer
							? Buffer.from(raw).toString("utf-8")
							: "";
		if (!text || Buffer.byteLength(text, "utf-8") > MAX_RAW_MESSAGE_BYTES) {
			return;
		}

		let msg: Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(text);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
				return;
			msg = parsed as Record<string, unknown>;
		} catch {
			return;
		}

		const type = typeof msg.type === "string" ? msg.type : "";
		const now = Date.now();

		switch (type) {
			case "ping": {
				const clientTime =
					typeof msg.clientTime === "number" && Number.isFinite(msg.clientTime)
						? msg.clientTime
						: now;
				sendJson(participant.ws, {
					type: "pong",
					clientTime,
					serverTime: now,
				});
				return;
			}

			case "request_sync": {
				sendJson(participant.ws, {
					type: "playback_update",
					serverTime: now,
					actorUsername: participant.username,
					action: "sync",
					playback: { ...room.playback },
				});
				return;
			}

			case "chat": {
				const body =
					typeof msg.text === "string"
						? msg.text.trim().slice(0, MAX_CHAT_LENGTH)
						: "";
				if (!body) return;
				this.pushChat(room, {
					id: randomBytes(6).toString("hex"),
					kind: "chat",
					userId: participant.userId,
					username: participant.username,
					hasAvatar: participant.hasAvatar,
					text: body,
					timestamp: now,
				});
				return;
			}

			case "play": {
				if (!this.canControl(room, participant)) {
					this.denyControl(room, participant.ws);
					return;
				}
				const live = this.livePlayback(room, now);
				room.playback = {
					playing: true,
					position: clampPosition(msg.position, live.position),
					playbackRate: room.playback.playbackRate,
					updatedAt: now,
				};
				this.broadcast(room, {
					type: "playback_update",
					serverTime: now,
					actorUsername: participant.username,
					action: "play",
					playback: { ...room.playback },
				});
				return;
			}

			case "pause": {
				if (!this.canControl(room, participant)) {
					this.denyControl(room, participant.ws);
					return;
				}
				const live = this.livePlayback(room, now);
				room.playback = {
					playing: false,
					position: clampPosition(msg.position, live.position),
					playbackRate: room.playback.playbackRate,
					updatedAt: now,
				};
				this.broadcast(room, {
					type: "playback_update",
					serverTime: now,
					actorUsername: participant.username,
					action: "pause",
					playback: { ...room.playback },
				});
				return;
			}

			case "seek": {
				if (!this.canControl(room, participant)) {
					this.denyControl(room, participant.ws);
					return;
				}
				const live = this.livePlayback(room, now);
				room.playback = {
					playing: room.playback.playing,
					position: clampPosition(msg.position, live.position),
					playbackRate: room.playback.playbackRate,
					updatedAt: now,
				};
				this.broadcast(room, {
					type: "playback_update",
					serverTime: now,
					actorUsername: participant.username,
					action: "seek",
					playback: { ...room.playback },
				});
				return;
			}

			case "rate": {
				if (!this.canControl(room, participant)) {
					this.denyControl(room, participant.ws);
					return;
				}
				const live = this.livePlayback(room, now);
				room.playback = {
					playing: room.playback.playing,
					position: clampPosition(msg.position, live.position),
					playbackRate: clampRate(msg.playbackRate, room.playback.playbackRate),
					updatedAt: now,
				};
				this.broadcast(room, {
					type: "playback_update",
					serverTime: now,
					actorUsername: participant.username,
					action: "rate",
					playback: { ...room.playback },
				});
				return;
			}

			case "set_media": {
				if (!this.canControl(room, participant)) {
					this.denyControl(room, participant.ws);
					return;
				}
				const resolved = await this.resolveMediaPayload(
					room,
					msg.media,
					user,
					state,
				);
				if (!resolved.ok) {
					sendJson(participant.ws, {
						type: "error",
						code: "invalid_media",
						message: resolved.message,
					});
					return;
				}
				const updatedAt = Date.now();
				room.media = resolved.media;
				room.optimizedFilePath = resolved.optimizedFilePath;
				room.playback = {
					playing: false,
					position: 0,
					playbackRate: 1,
					updatedAt,
				};
				this.broadcast(room, {
					type: "media_update",
					serverTime: updatedAt,
					actorUsername: participant.username,
					media: room.media,
					playback: { ...room.playback },
				});
				this.pushSystem(
					room,
					room.media
						? `${participant.username} loaded "${room.media.title}"`
						: `${participant.username} cleared the video`,
				);
				return;
			}

			case "set_control_mode": {
				if (
					participant.userId === null ||
					room.hostUserId !== participant.userId
				) {
					sendJson(participant.ws, {
						type: "error",
						code: "host_only",
						message: "Only the host can change control permissions",
					});
					return;
				}
				const mode =
					msg.controlMode === "everyone"
						? "everyone"
						: msg.controlMode === "host"
							? "host"
							: null;
				if (!mode || mode === room.controlMode) return;
				room.controlMode = mode;
				for (const [id, p] of room.participants) {
					sendJson(p.ws, {
						type: "room_state",
						serverTime: now,
						selfClientId: id,
						room: this.snapshot(room),
						chat: room.chat,
					});
				}
				this.pushSystem(
					room,
					mode === "everyone"
						? `${participant.username} allowed everyone to control playback`
						: `${participant.username} restricted playback controls to host only`,
				);
				return;
			}

			case "transfer_host": {
				if (
					participant.userId === null ||
					room.hostUserId !== participant.userId
				) {
					sendJson(participant.ws, {
						type: "error",
						code: "host_only",
						message: "Only the host can transfer host privileges",
					});
					return;
				}
				const targetUserId =
					typeof msg.targetUserId === "number" ? msg.targetUserId : null;
				if (!targetUserId || targetUserId === room.hostUserId) return;
				const target = [...room.participants.values()].find(
					(p) => p.userId === targetUserId,
				);
				if (!target || target.userId === null) return;
				room.hostUserId = target.userId;
				room.hostUsername = target.username;
				this.broadcast(room, {
					type: "participants_update",
					hostUserId: room.hostUserId,
					participants: this.participantList(room),
				});
				this.pushSystem(
					room,
					`${participant.username} transferred host to ${target.username}`,
				);
				return;
			}
		}
	}

	private denyControl(room: WatchRoom, ws: WebSocket): void {
		sendJson(ws, {
			type: "error",
			code: "not_allowed",
			message: "Only the room host can control playback",
		});
		sendJson(ws, {
			type: "playback_update",
			serverTime: Date.now(),
			actorUsername: room.hostUsername,
			action: "sync",
			playback: { ...room.playback },
		});
	}

	private ensurePublicLinkSlug(state: AppState, fileId: number): string {
		const now = nowIso();
		const existing = state.db.get<{ slug: string }>(
			`SELECT slug FROM links
       WHERE file_id = $fileId AND active = 1
         AND max_uses IS NULL
         AND (expires_at IS NULL OR expires_at > $now)
       ORDER BY id ASC LIMIT 1`,
			{ $fileId: fileId, $now: now },
		);
		if (existing?.slug) return existing.slug;

		const slug = newSlug();
		state.db.run(
			`INSERT INTO links (file_id, slug, use_count, active, created_at)
       VALUES ($fileId, $slug, 0, 1, $now)`,
			{ $fileId: fileId, $slug: slug, $now: now },
		);
		return slug;
	}

	private async maybeOptimizeForNetwork(
		file: FileRow,
		blob: BlobWatchRow | undefined,
		codecs: MediaCodecProfile | null,
		state: AppState,
		optimizeRequested: boolean,
	): Promise<
		| { ok: true; optimized: false }
		| {
				ok: true;
				optimized: true;
				outputPath: string;
				mode: OptimizeMode;
				sizeBytes: number;
				sha256: string;
				codecs: MediaCodecProfile | null;
		  }
		| { ok: false; message: string }
	> {
		if (!optimizeRequested) return { ok: true, optimized: false };

		if (!state.settings.w2gFfmpegOptimize) {
			return {
				ok: false,
				message: "FFmpeg network optimization is disabled on this server",
			};
		}
		if (!isFfmpegAvailable()) {
			return {
				ok: false,
				message: "FFmpeg is not installed on this server",
			};
		}
		if (!isDirectlyStreamable(state.db, file)) {
			return {
				ok: false,
				message: "Only untransformed files can be optimized with FFmpeg",
			};
		}

		let fullPath: string;
		try {
			fullPath = safeJoin(storageRoot(), file.storage_path);
		} catch {
			return { ok: false, message: "Invalid storage path" };
		}
		if (!existsSync(fullPath)) {
			await ensureBlobAvailable(state, file, fullPath);
		}
		if (!existsSync(fullPath)) {
			return {
				ok: false,
				message: "Media file is not available on disk for optimization",
			};
		}

		const cacheKey = blob?.sha256
			? blob.sha256.slice(0, 32)
			: `file-${file.id}-${file.size_bytes}`;
		const result = await optimizeMediaForNetwork(fullPath, cacheKey, codecs);
		if (!result.ok) return result;

		let optCodecs: MediaCodecProfile | null = null;
		try {
			optCodecs = await probeMediaCodecs(result.outputPath, "optimized.mp4");
		} catch {
			// Non-fatal
		}
		return {
			ok: true,
			optimized: true,
			outputPath: result.outputPath,
			mode: result.mode,
			sizeBytes: result.sizeBytes,
			sha256: result.sha256,
			codecs: optCodecs ?? codecs,
		};
	}

	private async resolveMediaPayload(
		room: WatchRoom,
		raw: unknown,
		user: UserRow | null,
		state: AppState,
	): Promise<
		| { ok: true; media: WatchMedia | null; optimizedFilePath: string | null }
		| { ok: false; message: string }
	> {
		if (raw === null) return { ok: true, media: null, optimizedFilePath: null };
		if (!raw || typeof raw !== "object") {
			return { ok: false, message: "Invalid media payload" };
		}
		const input = raw as Record<string, unknown>;
		const optimizeRequested = input.optimizeForNetwork === true;

		if (input.kind === "library") {
			const fileId =
				typeof input.fileId === "number" && Number.isInteger(input.fileId)
					? input.fileId
					: null;
			if (!fileId) return { ok: false, message: "Invalid library file ID" };
			const file = state.db.get<FileRow>("SELECT * FROM files WHERE id = $id", {
				$id: fileId,
			});
			if (
				!file ||
				file.directory_id === null ||
				!isPlayableContentType(file.content_type)
			) {
				return { ok: false, message: "Media file not found in library" };
			}
			const dir = state.db.get<DirectoryRow>(
				"SELECT * FROM directories WHERE id = $id AND is_library = 1",
				{ $id: file.directory_id },
			);
			if (!dir || !canUserWatchLibraryDir(state, dir, user)) {
				return { ok: false, message: "Not entitled to play this media" };
			}
			if (
				["client", "sealed"].includes(
					resolveFileEncryption(state.db, file).mode,
				)
			) {
				return {
					ok: false,
					message:
						"End-to-end encrypted files cannot be streamed in Watch Together",
				};
			}
			const blob = file.blob_id
				? state.db.get<BlobWatchRow>(
						"SELECT media_duration_seconds, sha256 FROM content_blobs WHERE id = $id",
						{ $id: file.blob_id },
					)
				: undefined;

			// Best-effort codec probe for untransformed files present on disk.
			let codecs: MediaCodecProfile | null = null;
			if (isDirectlyStreamable(state.db, file)) {
				try {
					const fullPath = safeJoin(storageRoot(), file.storage_path);
					if (existsSync(fullPath)) {
						codecs = await probeMediaCodecs(fullPath, file.original_filename);
					}
				} catch {
					// Non-fatal: playback still works without codec hints.
				}
			}

			const opt = await this.maybeOptimizeForNetwork(
				file,
				blob,
				codecs,
				state,
				optimizeRequested,
			);
			if (!opt.ok) return opt;

			const roomParam = `room=${encodeURIComponent(room.code)}`;
			const baseSrc = `/api/media/stream/${file.id}?${roomParam}`;
			const optSrc = `/api/w2g/rooms/${encodeURIComponent(room.code)}/optimized`;

			return {
				ok: true,
				optimizedFilePath: opt.optimized ? opt.outputPath : null,
				media: {
					kind: "library",
					src: opt.optimized ? optSrc : baseSrc,
					downloadUrl: opt.optimized
						? `${optSrc}?download=1`
						: `${baseSrc}&download=1`,
					title: file.original_filename,
					fileId: file.id,
					collectionSlug: dir.slug,
					collectionTitle: dir.title,
					contentType: opt.optimized ? "video/mp4" : file.content_type,
					durationSeconds: blob?.media_duration_seconds ?? null,
					sizeBytes: opt.optimized ? opt.sizeBytes : file.size_bytes,
					sha256: opt.optimized ? opt.sha256 : (blob?.sha256 ?? null),
					codecs: opt.optimized ? opt.codecs : codecs,
					seekable: opt.optimized ? true : isDirectlyStreamable(state.db, file),
					optimized: opt.optimized,
					optimizeMode: opt.optimized ? opt.mode : undefined,
				},
			};
		}

		if (input.kind === "file") {
			if (!user) {
				return {
					ok: false,
					message: "Sign in to load files from your account",
				};
			}
			const fileId =
				typeof input.fileId === "number" && Number.isInteger(input.fileId)
					? input.fileId
					: null;
			if (!fileId) return { ok: false, message: "Invalid file ID" };
			const file = state.db.get<FileRow>("SELECT * FROM files WHERE id = $id", {
				$id: fileId,
			});
			if (!file) return { ok: false, message: "File not found" };
			if (file.owner_id !== user.id && user.role !== "master") {
				return { ok: false, message: "Not entitled to play this file" };
			}
			if (!isPlayableContentType(file.content_type)) {
				return {
					ok: false,
					message: "Only video and audio files can be played in Watch Together",
				};
			}

			const eff = resolveFileEncryption(state.db, file);
			if (eff.mode === "client" || eff.mode === "sealed") {
				return {
					ok: false,
					message:
						"End-to-end encrypted files cannot be streamed in Watch Together",
				};
			}
			let ekSuffix = "";
			if (eff.mode === "server") {
				if (eff.passwordLocked || !eff.accessBlob) {
					return {
						ok: false,
						message:
							"Password-protected files cannot be streamed in Watch Together",
					};
				}
				const accessKey = openBox(
					getMasterKey(state.settings),
					Buffer.from(eff.accessBlob),
				).toString("utf-8");
				ekSuffix = `?ek=${encodeURIComponent(accessKey)}`;
			}

			const blob = file.blob_id
				? state.db.get<BlobWatchRow>(
						"SELECT media_duration_seconds, sha256 FROM content_blobs WHERE id = $id",
						{ $id: file.blob_id },
					)
				: undefined;

			let codecs: MediaCodecProfile | null = null;
			if (isDirectlyStreamable(state.db, file)) {
				try {
					const fullPath = safeJoin(storageRoot(), file.storage_path);
					if (existsSync(fullPath)) {
						codecs = await probeMediaCodecs(fullPath, file.original_filename);
					}
				} catch {
					// Non-fatal
				}
			}

			const opt = await this.maybeOptimizeForNetwork(
				file,
				blob,
				codecs,
				state,
				optimizeRequested,
			);
			if (!opt.ok) return opt;

			// Reuse an existing active public link or create one so everyone in the
			// room (including guests) can stream and download directly.
			const slug = this.ensurePublicLinkSlug(state, file.id);
			const publicRawUrl = `/api/file/${encodeURIComponent(slug)}/raw${ekSuffix}`;
			const optSrc = `/api/w2g/rooms/${encodeURIComponent(room.code)}/optimized`;

			return {
				ok: true,
				optimizedFilePath: opt.optimized ? opt.outputPath : null,
				media: {
					kind: "file",
					src: opt.optimized ? optSrc : publicRawUrl,
					downloadUrl: opt.optimized ? `${optSrc}?download=1` : publicRawUrl,
					title: file.original_filename,
					fileId: file.id,
					shareSlug: slug,
					contentType: opt.optimized ? "video/mp4" : file.content_type,
					durationSeconds: blob?.media_duration_seconds ?? null,
					sizeBytes: opt.optimized ? opt.sizeBytes : file.size_bytes,
					sha256: opt.optimized ? opt.sha256 : (blob?.sha256 ?? null),
					codecs: opt.optimized ? opt.codecs : codecs,
					seekable: opt.optimized ? true : isDirectlyStreamable(state.db, file),
					optimized: opt.optimized,
					optimizeMode: opt.optimized ? opt.mode : undefined,
				},
			};
		}

		if (input.kind === "url") {
			const urlRaw = typeof input.url === "string" ? input.url.trim() : "";
			if (!urlRaw || urlRaw.length > 2048) {
				return { ok: false, message: "A valid video URL is required" };
			}
			let parsed: URL;
			try {
				parsed = new URL(urlRaw);
			} catch {
				return { ok: false, message: "Invalid URL format" };
			}
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
				return {
					ok: false,
					message: "Only http:// and https:// URLs are supported",
				};
			}
			const customTitle =
				typeof input.title === "string" ? input.title.trim().slice(0, 200) : "";
			const fallbackTitle =
				decodeURIComponent(
					parsed.pathname.split("/").filter(Boolean).pop() ?? parsed.hostname,
				) || parsed.hostname;
			return {
				ok: true,
				optimizedFilePath: null,
				media: {
					kind: "url",
					src: parsed.toString(),
					downloadUrl: parsed.toString(),
					title: customTitle || fallbackTitle,
					sizeBytes: null,
					sha256: null,
					codecs: null,
					seekable: true,
				},
			};
		}

		return { ok: false, message: "Unsupported media source kind" };
	}

	dispose(): void {
		for (const room of this.rooms.values()) {
			if (room.emptyTimer) clearTimeout(room.emptyTimer);
			for (const p of room.participants.values()) {
				try {
					p.ws.close(1001, "server shutting down");
				} catch {
					// ignore
				}
			}
			room.participants.clear();
		}
		this.rooms.clear();
	}
}

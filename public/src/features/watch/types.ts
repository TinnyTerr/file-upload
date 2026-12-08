/** Shared client-side types for Watch Together rooms and WebSocket messages.
 * Mirrors server/src/watch/rooms.ts and server/src/routes/w2g.ts. */

export type WatchControlMode = "host" | "everyone";

export interface CodecTrackInfo {
	index: number;
	codecName: string;
	label: string | null;
	codecString: string | null;
	profile: string | null;
	width?: number;
	height?: number;
	bitDepth?: number;
}

export interface MediaCodecProfile {
	container: string;
	mime: string;
	videoMime: string | null;
	audioMime: string | null;
	video: CodecTrackInfo[];
	audio: CodecTrackInfo[];
}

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
	optimizeMode?: "remux" | "transcode";
}

export type WatchMediaInput =
	| { kind: "library"; fileId: number; optimizeForNetwork?: boolean }
	| { kind: "file"; fileId: number; optimizeForNetwork?: boolean }
	| { kind: "url"; url: string; title?: string }
	| null;

export interface WatchCapabilities {
	ffmpeg_optimize_enabled: boolean;
	ffmpeg_available: boolean;
	ffmpeg_ready: boolean;
}

export interface WatchPlaybackState {
	playing: boolean;
	/** Position in seconds as of `updatedAt`. */
	position: number;
	playbackRate: number;
	/** Server timestamp (ms) when `position` was anchored. */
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

export interface WatchRoomSnapshot {
	code: string;
	hostUserId: number;
	controlMode: WatchControlMode;
	media: WatchMedia | null;
	playback: WatchPlaybackState;
	participants: WatchParticipantInfo[];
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

export type WatchConnectionStatus =
	| "idle"
	| "connecting"
	| "connected"
	| "reconnecting"
	| "not_found"
	| "error";

export type WatchServerMessage =
	| {
			type: "room_state";
			serverTime: number;
			selfClientId: string;
			room: WatchRoomSnapshot;
			chat: WatchChatMessage[];
	  }
	| {
			type: "playback_update";
			serverTime: number;
			actorUsername: string;
			action: "play" | "pause" | "seek" | "rate" | "sync";
			playback: WatchPlaybackState;
	  }
	| {
			type: "media_update";
			serverTime: number;
			actorUsername: string;
			media: WatchMedia | null;
			playback: WatchPlaybackState;
	  }
	| {
			type: "participants_update";
			hostUserId: number;
			participants: WatchParticipantInfo[];
	  }
	| {
			type: "chat_message";
			message: WatchChatMessage;
	  }
	| {
			type: "pong";
			clientTime: number;
			serverTime: number;
	  }
	| {
			type: "error";
			code: string;
			message: string;
	  };

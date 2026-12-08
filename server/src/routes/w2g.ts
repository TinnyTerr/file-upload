import { createReadStream, existsSync, statSync } from "node:fs";
import { Router } from "express";
import type { AppState } from "../appState.ts";
import { HttpError } from "../httpError.ts";
import { requireSession } from "../middleware/auth.ts";
import { requireActiveUser } from "../middleware/deps.ts";
import { BYTES_HEADERS } from "../middleware/securityHeaders.ts";
import { present } from "../present.ts";
import { requireCsrf } from "../security/csrf.ts";
import { isFfmpegAvailable } from "../watch/networkOptimize.ts";
import type { WatchControlMode } from "../watch/rooms.ts";

const CHUNK = 256 * 1024;

function parseSingleRange(
	header: string,
	fileSize: number,
): [number, number] | null {
	const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!m) return null;
	const [, a = "", b = ""] = m;
	if (!a && !b) return null;
	let start: number;
	let end: number;
	if (!a) {
		const suffix = Number(b);
		if (!Number.isFinite(suffix) || suffix <= 0) return null;
		start = Math.max(0, fileSize - suffix);
		end = fileSize - 1;
	} else if (!b) {
		start = Number(a);
		end = fileSize - 1;
	} else {
		start = Number(a);
		end = Math.min(Number(b), fileSize - 1);
	}
	if (
		!Number.isFinite(start) ||
		!Number.isFinite(end) ||
		start < 0 ||
		start > end ||
		start >= fileSize
	) {
		return null;
	}
	return [start, end];
}

/** REST endpoints for Watch Together room discovery, creation, capabilities,
 * and FFmpeg-optimized streaming. Live playback synchronization, presence, and
 * chat run over `/api/ws/w2g?code=<CODE>` (see server/src/ws.ts). */
export function w2gRouter(state: AppState): Router {
	const router = Router();

	/** Reports server-side Watch Together capabilities (e.g. FFmpeg network optimization gate). */
	router.get("/capabilities", (_req, res) => {
		const ffmpegAvailable = isFfmpegAvailable();
		res.json({
			ffmpeg_optimize_enabled: state.settings.w2gFfmpegOptimize,
			ffmpeg_available: ffmpegAvailable,
			ffmpeg_ready: state.settings.w2gFfmpegOptimize && ffmpegAvailable,
		});
	});

	/** Lists currently active rooms on this server. */
	router.get(
		"/rooms",
		requireSession(state),
		requireActiveUser(state),
		(_req, res) => {
			res.json({ rooms: state.watchRooms.listRooms() });
		},
	);

	/** Creates a new room owned by the caller and returns its join code. */
	router.post(
		"/rooms",
		requireSession(state),
		requireCsrf,
		requireActiveUser(state),
		(req, res) => {
			const user = present(req.currentUser);
			const body = (req.body ?? {}) as Record<string, unknown>;
			const controlMode: WatchControlMode =
				body.control_mode === "everyone" ? "everyone" : "host";
			const room = state.watchRooms.createRoom(user, { controlMode });
			res.status(201).json({
				code: room.code,
				control_mode: room.controlMode,
			});
		},
	);

	/** Checks whether a room code exists and returns its summary. */
	router.get(
		"/rooms/:code",
		requireSession(state),
		requireActiveUser(state),
		(req, res) => {
			const room = state.watchRooms.getRoom(req.params.code ?? "");
			if (!room) throw new HttpError(404, "watch room not found");
			res.json({
				code: room.code,
				host_username: room.hostUsername,
				media_title: room.media?.title ?? null,
				playing: room.playback.playing,
				participant_count: new Set(
					[...room.participants.values()].map((p) => p.userId),
				).size,
				control_mode: room.controlMode,
			});
		},
	);

	/** Streams (or downloads with ?download=1) the room's FFmpeg network-optimized
	 * MP4. Accessible to any participant holding the active room code. */
	router.get("/rooms/:code/optimized", (req, res) => {
		const room = state.watchRooms.getRoom(req.params.code ?? "");
		if (!room?.media?.optimized || !room.optimizedFilePath) {
			throw new HttpError(404, "no network-optimized stream for this room");
		}
		if (!existsSync(room.optimizedFilePath)) {
			throw new HttpError(404, "optimized media file is no longer cached");
		}

		const size = statSync(room.optimizedFilePath).size;
		const download = req.query.download === "1";
		const safeName = (room.media.title || "video")
			.replace(/\.[^.]+$/, "")
			.replace(/["\\\r\n]/g, "_");
		const headers: Record<string, string> = {
			...BYTES_HEADERS,
			"Content-Type": "video/mp4",
			"Accept-Ranges": "bytes",
			"Cache-Control": "private, max-age=3600",
			...(download
				? {
						"Content-Disposition": `attachment; filename="${safeName}-optimized.mp4"`,
					}
				: {}),
		};

		const rangeHeader = req.headers.range;
		if (rangeHeader) {
			const range = parseSingleRange(rangeHeader, size);
			if (!range) {
				res
					.status(416)
					.set({ "Content-Range": `bytes */${size}` })
					.end();
				return;
			}
			const [start, end] = range;
			res.status(206).set({
				...headers,
				"Content-Range": `bytes ${start}-${end}/${size}`,
				"Content-Length": String(end - start + 1),
			});
			createReadStream(room.optimizedFilePath, {
				start,
				end,
				highWaterMark: CHUNK,
			}).pipe(res);
			return;
		}

		res.status(200).set({
			...headers,
			"Content-Length": String(size),
		});
		createReadStream(room.optimizedFilePath, { highWaterMark: CHUNK }).pipe(
			res,
		);
	});

	return router;
}

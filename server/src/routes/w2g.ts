import { Router } from "express";
import type { AppState } from "../appState.ts";
import { HttpError } from "../httpError.ts";
import { requireSession } from "../middleware/auth.ts";
import { requireActiveUser } from "../middleware/deps.ts";
import { present } from "../present.ts";
import { requireCsrf } from "../security/csrf.ts";
import type { WatchControlMode } from "../watch/rooms.ts";

/** REST endpoints for Watch Together room discovery and creation.
 * Live playback synchronization, presence, and chat run over the WebSocket at
 * `/api/ws/w2g?code=<CODE>` (see server/src/ws.ts). */
export function w2gRouter(state: AppState): Router {
	const router = Router();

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

	return router;
}

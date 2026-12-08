import { timingSafeEqual } from "node:crypto";
import type { Server as HttpServer, IncomingMessage } from "node:http";
import type { Request } from "express";
import { type WebSocket, WebSocketServer } from "ws";
import type { AppState } from "./appState.ts";
import { activity } from "./cluster/activity.ts";
import type { ClusterEvent, EventPredicate } from "./cluster/eventBus.ts";
import { isUserBanned, type UserRow } from "./db/rows.ts";
import { getLogger } from "./logging.ts";
import { clientIp } from "./middleware/auth.ts";
import {
	ensurePermissions,
	hasPermission,
	missingRequiredCredential,
} from "./permissions.ts";
import { COOKIE_NAME } from "./security/sessions.ts";

/** Realtime event firehose. Mirrors app/routes/ws.py, adapted from FastAPI's
 * native WebSocket support to the `ws` package attached to Express's raw
 * http.Server (Express itself has no websocket support -- see index.ts,
 * which captures app.listen()'s return value and passes it here).
 *
 * Two cookie-authenticated endpoints plus the cluster firehose:
 *  - GET /api/ws/events -- per-user live stream, authenticated by the
 *    session cookie. A master receives every event; a regular user only
 *    their own (actor === username).
 *  - GET /api/ws/cluster-activity -- live cluster span trace stream.
 *  - GET /api/admin/cluster/firehose -- the full, password-independent
 *    firehose for cluster nodes and external monitoring, authenticated by
 *    the cluster token (?token= or Authorization: Bearer). */

const log = getLogger("app.ws");

/** The upgrade handler gets a raw `IncomingMessage`, not an Express `Request`,
 * so `clientIp` can't be called directly. The shim gives it the two things it
 * touches -- `header()` and `socket` -- rather than duplicating the
 * proxy-header trust rules here, where they would drift. */
function peerIp(state: AppState, req: IncomingMessage): string {
	const shim = {
		header(name: string): string | undefined {
			const value = req.headers[name.toLowerCase()];
			return Array.isArray(value) ? value[0] : value;
		},
		socket: req.socket,
	};
	return clientIp(state, shim as unknown as Request) || "unknown";
}

/** Logs the connection's lifetime once it closes, so a socket that opens and
 * immediately drops is distinguishable from one that stayed up. */
function logConnection(ws: WebSocket, path: string, who: string): void {
	const openedAt = Date.now();
	log.info(`websocket open ${path} ${who}`);
	ws.on("close", (code: number) => {
		const seconds = ((Date.now() - openedAt) / 1000).toFixed(1);
		log.info(`websocket close ${path} ${who} code=${code} after ${seconds}s`);
	});
	ws.on("error", (err: Error) => {
		log.warning(`websocket error ${path} ${who}: ${err.message}`);
	});
}

/** A refused upgrade is logged at WARNING: it is either a misconfigured client
 * or someone probing the endpoints, and neither should need DEBUG to see. */
function rejectUpgrade(
	socket: { destroy(): void },
	path: string,
	ip: string,
	reason: string,
): void {
	log.warning(`websocket rejected ${path} ip=${ip}: ${reason}`);
	socket.destroy();
}

function parseCookies(header: string | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!header) return out;
	for (const part of header.split(";")) {
		const idx = part.indexOf("=");
		if (idx === -1) continue;
		const key = part.slice(0, idx).trim();
		const value = part.slice(idx + 1).trim();
		if (key) out[key] = decodeURIComponent(value);
	}
	return out;
}

function afterId(url: URL): number {
	const raw = url.searchParams.get("after");
	const n = Number(raw ?? "0");
	return Number.isFinite(n) ? n : 0;
}

/** Replays buffered events newer than afterId, then forwards live events
 * until the socket closes. */
function pump(
	state: AppState,
	ws: WebSocket,
	predicate: EventPredicate,
	after: number,
): void {
	for (const event of state.eventBus.recent({ afterId: after, predicate })) {
		ws.send(JSON.stringify({ type: "event", ...event }));
	}
	ws.send(
		JSON.stringify({ type: "ready", buffered: state.eventBus.subscriberCount }),
	);

	const unsubscribe = state.eventBus.subscribe(
		predicate,
		(event: ClusterEvent) => {
			if (ws.readyState === ws.OPEN) {
				ws.send(JSON.stringify({ type: "event", ...event }));
			}
		},
	);
	ws.on("close", unsubscribe);
	ws.on("error", unsubscribe);
}

/** Whether a handshake's `Origin` names the host the request arrived at. */
function sameHost(origin: string, host: string | undefined): boolean {
	if (!host) return false;
	try {
		return new URL(origin).host.toLowerCase() === host.toLowerCase();
	} catch {
		return false;
	}
}

function safeTokenEqual(presented: string, expected: string): boolean {
	const a = Buffer.from(presented);
	const b = Buffer.from(expected);
	return (
		!!presented && !!expected && a.length === b.length && timingSafeEqual(a, b)
	);
}

export function setupWebSockets(server: HttpServer, state: AppState): void {
	const userWss = new WebSocketServer({ noServer: true });
	const firehoseWss = new WebSocketServer({ noServer: true });
	const activityWss = new WebSocketServer({ noServer: true });
	const watchWss = new WebSocketServer({ noServer: true });

	server.on("upgrade", (req: IncomingMessage, socket, head) => {
		const url = new URL(req.url ?? "/", "http://internal");
		const path = url.pathname;
		const ip = peerIp(state, req);

		// Cookie-authenticated sockets reject cross-origin browser handshakes
		// outright rather than relying on SameSite cookie withholding.
		if (path === "/api/ws/events") {
			const origin = req.headers.origin;
			if (origin && !sameHost(origin, req.headers.host)) {
				rejectUpgrade(
					socket,
					path,
					ip,
					`cross-origin handshake from ${origin}`,
				);
				return;
			}
		}

		if (path === "/api/ws/events") {
			const cookies = parseCookies(req.headers.cookie);
			const sessionRow = state.sessionManager.resolve(
				state.db,
				cookies[COOKIE_NAME],
			);
			if (!sessionRow) {
				rejectUpgrade(socket, path, ip, "no valid session cookie");
				return;
			}
			const user = state.db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
				$id: sessionRow.user_id,
			});
			if (
				!user ||
				isUserBanned(user) ||
				user.must_change_credentials ||
				missingRequiredCredential(state.db, user)
			) {
				rejectUpgrade(
					socket,
					path,
					ip,
					user ? "account must change credentials" : "session user is gone",
				);
				return;
			}
			userWss.handleUpgrade(req, socket, head, (ws) => {
				logConnection(ws, path, `user=${user.username} ip=${ip}`);
				const predicate: EventPredicate =
					user.role === "master"
						? () => true
						: (e) => e.actor === user.username;
				pump(state, ws, predicate, afterId(url));
			});
			return;
		}

		if (path === "/api/ws/cluster-activity") {
			const origin = req.headers.origin;
			if (origin && !sameHost(origin, req.headers.host)) {
				rejectUpgrade(
					socket,
					path,
					ip,
					`cross-origin handshake from ${origin}`,
				);
				return;
			}
			const cookies = parseCookies(req.headers.cookie);
			const sessionRow = state.sessionManager.resolve(
				state.db,
				cookies[COOKIE_NAME],
			);
			const user = sessionRow
				? state.db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
						$id: sessionRow.user_id,
					})
				: undefined;
			if (
				!user ||
				isUserBanned(user) ||
				user.must_change_credentials ||
				missingRequiredCredential(state.db, user)
			) {
				rejectUpgrade(socket, path, ip, "no valid session");
				return;
			}
			const perm = ensurePermissions(state.db, user.id, {
				master: user.role === "master",
			});
			if (!hasPermission(perm, "can_manage_cluster")) {
				rejectUpgrade(socket, path, ip, "can_manage_cluster not held");
				return;
			}
			activityWss.handleUpgrade(req, socket, head, (ws) => {
				logConnection(ws, path, `user=${user.username} ip=${ip}`);
				// Tracing costs nothing until the first of these subscribes, and
				// stops again when the last leaves -- see cluster/activity.ts.
				const unsubscribe = activity.subscribe((msg) => {
					// A stalled browser must not make this process buffer for it.
					if (ws.readyState === ws.OPEN && ws.bufferedAmount < 1_000_000) {
						ws.send(JSON.stringify(msg));
					}
				});
				ws.on("close", unsubscribe);
				ws.on("error", unsubscribe);
			});
			return;
		}

		if (path === "/api/ws/w2g") {
			const origin = req.headers.origin;
			if (origin && !sameHost(origin, req.headers.host)) {
				rejectUpgrade(
					socket,
					path,
					ip,
					`cross-origin handshake from ${origin}`,
				);
				return;
			}
			const cookies = parseCookies(req.headers.cookie);
			const sessionRow = state.sessionManager.resolve(
				state.db,
				cookies[COOKIE_NAME],
			);
			const candidate = sessionRow
				? state.db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
						$id: sessionRow.user_id,
					})
				: undefined;
			if (candidate && isUserBanned(candidate)) {
				rejectUpgrade(socket, path, ip, "account is banned");
				return;
			}
			// Guests (no valid session) are allowed to join an existing room by its
			// UUIDv7 code; signed-in active users attach with their account identity.
			const user =
				candidate &&
				!candidate.must_change_credentials &&
				!missingRequiredCredential(state.db, candidate)
					? candidate
					: null;

			const code = url.searchParams.get("code") ?? "";
			const guestName = url.searchParams.get("name") ?? undefined;
			const room = state.watchRooms.getRoom(code);
			watchWss.handleUpgrade(req, socket, head, (ws) => {
				if (!room) {
					log.info(
						`websocket w2g room_not_found code=${code} user=${user?.username ?? "guest"} ip=${ip}`,
					);
					ws.send(
						JSON.stringify({
							type: "error",
							code: "room_not_found",
							message: "Watch room not found or expired",
						}),
					);
					ws.close(4004, "room not found");
					return;
				}
				logConnection(
					ws,
					path,
					`room=${room.code} user=${user?.username ?? "guest"} ip=${ip}`,
				);
				let alive = true;
				ws.on("pong", () => {
					alive = true;
				});
				const heartbeat = setInterval(() => {
					if (!alive) {
						ws.terminate();
						return;
					}
					alive = false;
					if (ws.readyState === ws.OPEN) ws.ping();
				}, 25_000);
				heartbeat.unref();
				const stopHeartbeat = () => clearInterval(heartbeat);
				ws.on("close", stopHeartbeat);
				ws.on("error", stopHeartbeat);

				state.watchRooms.attachClient(room, user, ws, state, { guestName });
			});
			return;
		}

		if (path === "/api/admin/cluster/firehose") {
			let presented = url.searchParams.get("token") ?? "";
			if (!presented) {
				const header = req.headers.authorization ?? "";
				presented = header.startsWith("Bearer ")
					? header.slice("Bearer ".length).trim()
					: "";
			}
			if (!safeTokenEqual(presented, state.clusterToken)) {
				rejectUpgrade(
					socket,
					path,
					ip,
					presented ? "cluster token mismatch" : "no cluster token presented",
				);
				return;
			}
			firehoseWss.handleUpgrade(req, socket, head, (ws) => {
				logConnection(ws, path, `cluster-token ip=${ip}`);
				pump(state, ws, () => true, afterId(url));
			});
			return;
		}

		rejectUpgrade(socket, path, ip, "no websocket route at this path");
	});

	log.info(
		"websocket routes attached: /api/ws/events, /api/ws/cluster-activity, /api/ws/w2g, /api/admin/cluster/firehose",
	);
}

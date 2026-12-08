import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { createApp } from "../../server/src/app.ts";
import { createAppState } from "../../server/src/appState.ts";
import { nowIso } from "../../server/src/db/rows.ts";
import { createSqliteDb } from "../../server/src/db/sqlite.ts";
import { parseFfprobeCodecs } from "../../server/src/storage/codecProbe.ts";
import { buildFfmpegOptimizeArgs } from "../../server/src/watch/networkOptimize.ts";
import { setupWebSockets } from "../../server/src/ws.ts";
import { makeDirectory, makeUser, testSettings } from "./harness.ts";

const UUIDV7_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface WsHarness {
	server: HttpServer;
	baseUrl: string;
	wsUrl: string;
	db: ReturnType<typeof createSqliteDb>;
	state: ReturnType<typeof createAppState>;
	signIn: (userId: number) => { cookie: string; csrf: string };
	close: () => void;
}

async function makeWsHarness(): Promise<WsHarness> {
	const settings = testSettings();
	const db = createSqliteDb(":memory:");
	const state = createAppState(settings, db);
	const app = createApp(state);
	const server = app.listen(0);
	await new Promise<void>((resolve) => server.once("listening", resolve));
	setupWebSockets(server, state);
	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : 0;

	return {
		server,
		baseUrl: `http://127.0.0.1:${port}`,
		wsUrl: `ws://127.0.0.1:${port}`,
		db,
		state,
		signIn(userId: number) {
			const { cookieValue, csrfToken } = state.sessionManager.create(
				db,
				userId,
				{ ip: "127.0.0.1", userAgent: "test" },
			);
			return { cookie: `fu_session=${cookieValue}`, csrf: csrfToken };
		},
		close() {
			state.watchRooms.dispose();
			server.close();
			db.close();
		},
	};
}

class MessageQueue {
	private readonly items: Array<Record<string, unknown>> = [];
	private readonly waiters: Array<(msg: Record<string, unknown>) => void> = [];

	constructor(ws: WebSocket) {
		ws.on("message", (raw) => {
			const msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
			const waiter = this.waiters.shift();
			if (waiter) waiter(msg);
			else this.items.push(msg);
		});
	}

	async nextMatch(
		predicate: (msg: Record<string, unknown>) => boolean,
		label: string,
		timeoutMs = 3000,
	): Promise<Record<string, unknown>> {
		const deadline = Date.now() + timeoutMs;
		while (true) {
			const idx = this.items.findIndex(predicate);
			if (idx !== -1) {
				const [hit] = this.items.splice(idx, 1);
				if (hit) return hit;
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				throw new Error(`Timed out waiting for WS message (${label})`);
			}
			const msg = await new Promise<Record<string, unknown>>(
				(resolve, reject) => {
					const timer = setTimeout(() => {
						const pos = this.waiters.indexOf(onMsg);
						if (pos !== -1) this.waiters.splice(pos, 1);
						reject(new Error(`Timed out waiting for WS message (${label})`));
					}, remaining);
					const onMsg = (m: Record<string, unknown>) => {
						clearTimeout(timer);
						resolve(m);
					};
					this.waiters.push(onMsg);
				},
			);
			if (predicate(msg)) return msg;
		}
	}

	nextOfType(type: string, timeoutMs = 3000): Promise<Record<string, unknown>> {
		return this.nextMatch((m) => m.type === type, `type="${type}"`, timeoutMs);
	}
}

function connectWs(
	url: string,
	cookie?: string,
): Promise<{ ws: WebSocket; queue: MessageQueue }> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url, {
			headers: cookie ? { Cookie: cookie } : undefined,
		});
		const queue = new MessageQueue(ws);
		let settled = false;
		ws.on("error", (err) => {
			if (!settled) {
				settled = true;
				reject(err);
			}
		});
		ws.once("open", () => {
			if (!settled) {
				settled = true;
				resolve({ ws, queue });
			}
		});
	});
}

let activeHarness: WsHarness | null = null;
let tempStorageDir: string | null = null;
const prevStorageDir = process.env.FILEUPLOAD_STORAGE;

afterEach(() => {
	activeHarness?.close();
	activeHarness = null;
	if (tempStorageDir) {
		rmSync(tempStorageDir, { recursive: true, force: true });
		tempStorageDir = null;
	}
	if (prevStorageDir === undefined) delete process.env.FILEUPLOAD_STORAGE;
	else process.env.FILEUPLOAD_STORAGE = prevStorageDir;
});

describe("Watch Together (REST + WebSockets + Guests + Codecs)", () => {
	test("creates UUIDv7 rooms, lists, and looks up rooms over REST", async () => {
		const h = await makeWsHarness();
		activeHarness = h;
		const alice = await makeUser(h.db, "alice");
		const auth = h.signIn(alice.id);

		// Unauthenticated callers cannot list or create rooms.
		const unauthList = await fetch(`${h.baseUrl}/api/w2g/rooms`);
		expect(unauthList.status).toBe(401);

		const createRes = await fetch(`${h.baseUrl}/api/w2g/rooms`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: auth.cookie,
				"X-CSRF-Token": auth.csrf,
			},
			body: JSON.stringify({ control_mode: "host" }),
		});
		expect(createRes.status).toBe(201);
		const created = (await createRes.json()) as {
			code: string;
			control_mode: string;
		};
		expect(UUIDV7_RE.test(created.code)).toBe(true);
		expect(created.control_mode).toBe("host");

		const listRes = await fetch(`${h.baseUrl}/api/w2g/rooms`, {
			headers: { Cookie: auth.cookie },
		});
		expect(listRes.status).toBe(200);
		const listed = (await listRes.json()) as {
			rooms: Array<{ code: string; hostUsername: string }>;
		};
		expect(listed.rooms.some((r) => r.code === created.code)).toBe(true);

		const missingRes = await fetch(
			`${h.baseUrl}/api/w2g/rooms/00000000-0000-7000-8000-000000000000`,
			{
				headers: { Cookie: auth.cookie },
			},
		);
		expect(missingRes.status).toBe(404);
	});

	test("reports room_not_found with code 4004 for guests and users alike", async () => {
		const h = await makeWsHarness();
		activeHarness = h;

		const { ws, queue } = await connectWs(
			`${h.wsUrl}/api/ws/w2g?code=00000000-0000-7000-8000-000000000000`,
		);
		const closePromise = new Promise<number>((resolve) => {
			ws.once("close", (code) => resolve(code));
		});
		const errMsg = await queue.nextOfType("error");
		expect(errMsg.code).toBe("room_not_found");
		expect(await closePromise).toBe(4004);
	});

	test("allows unauthenticated guest to join by code and stream/download restricted library media", async () => {
		tempStorageDir = mkdtempSync(join(tmpdir(), "fu-w2g-"));
		process.env.FILEUPLOAD_STORAGE = tempStorageDir;

		const h = await makeWsHarness();
		activeHarness = h;
		const alice = await makeUser(h.db, "alice");
		const aliceAuth = h.signIn(alice.id);

		// Create a restricted library folder with a video file on disk.
		const dirId = makeDirectory(h.db, {
			ownerId: alice.id,
			title: "Private Movies",
		});
		h.db.run(
			`UPDATE directories SET is_library = 1, library_visibility = 'restricted', library_published_at = $now WHERE id = $id`,
			{ $now: nowIso(), $id: dirId },
		);
		const payload = Buffer.from("fake-mp4-video-bytes-for-w2g-test");
		const sha256 = createHash("sha256").update(payload).digest("hex");
		const relPath = "ab/cd/test-movie.mp4";
		mkdirSync(join(tempStorageDir, "ab/cd"), { recursive: true });
		writeFileSync(join(tempStorageDir, relPath), payload);

		h.db.run(
			`INSERT INTO content_blobs (storage_path, content_type, size_bytes, stored_size_bytes,
         sha256, sha1, md5, blake2b, stored_sha256, transform_key, ref_count, archived, created_at)
       VALUES ($path, 'video/mp4', $size, $size, $sha, '', '', '', $sha, 'plain', 1, 0, $now)`,
			{ $path: relPath, $size: payload.length, $sha: sha256, $now: nowIso() },
		);
		const blobId = (
			h.db.get<{ id: number }>("SELECT last_insert_rowid() AS id") as {
				id: number;
			}
		).id;

		h.db.run(
			`INSERT INTO files (owner_id, blob_id, directory_id, storage_path, original_filename,
         source_type, size_bytes, stored_size_bytes, content_type, encryption_mode,
         encryption_overridden, created_at)
       VALUES ($owner, $blob, $dir, $path, 'movie.mp4', 'upload', $size, $size, 'video/mp4', 'none', 0, $now)`,
			{
				$owner: alice.id,
				$blob: blobId,
				$dir: dirId,
				$path: relPath,
				$size: payload.length,
				$now: nowIso(),
			},
		);
		const fileId = (
			h.db.get<{ id: number }>("SELECT last_insert_rowid() AS id") as {
				id: number;
			}
		).id;

		// Without a room code, unauthenticated access to restricted stream is 401.
		const denied = await fetch(`${h.baseUrl}/api/media/stream/${fileId}`);
		expect(denied.status).toBe(401);

		const room = h.state.watchRooms.createRoom(alice);
		const { ws: wsAlice, queue: qAlice } = await connectWs(
			`${h.wsUrl}/api/ws/w2g?code=${room.code}`,
			aliceAuth.cookie,
		);
		await qAlice.nextOfType("room_state");

		// Unauthenticated guest joins with code + display name.
		const { ws: wsGuest, queue: qGuest } = await connectWs(
			`${h.wsUrl}/api/ws/w2g?code=${room.code}&name=CinemaGuest`,
		);
		const guestInit = await qGuest.nextOfType("room_state");
		const participants = (
			guestInit.room as {
				participants: Array<{ username: string; isGuest: boolean }>;
			}
		).participants;
		expect(
			participants.some((p) => p.username === "CinemaGuest" && p.isGuest),
		).toBe(true);

		// Host loads the restricted library file.
		wsAlice.send(
			JSON.stringify({ type: "set_media", media: { kind: "library", fileId } }),
		);
		const mediaMsg = await qGuest.nextOfType("media_update");
		const media = mediaMsg.media as {
			src: string;
			downloadUrl: string;
			sha256: string;
			sizeBytes: number;
		};
		expect(media.sha256).toBe(sha256);
		expect(media.sizeBytes).toBe(payload.length);
		expect(media.src).toContain(`room=${room.code}`);

		// Guest can now stream and pre-download the file using the room code only!
		const streamRes = await fetch(`${h.baseUrl}${media.src}`);
		expect(streamRes.status).toBe(200);
		expect(Buffer.from(await streamRes.arrayBuffer())).toEqual(payload);

		const downloadRes = await fetch(`${h.baseUrl}${media.downloadUrl}`);
		expect(downloadRes.status).toBe(200);
		expect(downloadRes.headers.get("content-disposition")).toContain(
			"attachment;",
		);

		// Once host clears the media, the room code no longer authorizes that file.
		wsAlice.send(JSON.stringify({ type: "set_media", media: null }));
		await qGuest.nextOfType("media_update");
		const revoked = await fetch(`${h.baseUrl}${media.src}`);
		expect(revoked.status).toBe(401);

		wsAlice.close(1000);
		wsGuest.close(1000);
	});

	test("synchronizes media, playback, permissions, chat, and host handoff over WS", async () => {
		const h = await makeWsHarness();
		activeHarness = h;
		const alice = await makeUser(h.db, "alice");
		const bob = await makeUser(h.db, "bob");
		const aliceAuth = h.signIn(alice.id);
		const bobAuth = h.signIn(bob.id);

		const room = h.state.watchRooms.createRoom(alice);

		const { ws: wsAlice, queue: qAlice } = await connectWs(
			`${h.wsUrl}/api/ws/w2g?code=${room.code}`,
			aliceAuth.cookie,
		);
		const aliceInit = await qAlice.nextOfType("room_state");
		expect((aliceInit.room as { code: string }).code).toBe(room.code);

		const { ws: wsBob, queue: qBob } = await connectWs(
			`${h.wsUrl}/api/ws/w2g?code=${room.code}`,
			bobAuth.cookie,
		);
		await qBob.nextOfType("room_state");

		// Ping/pong clock sync
		wsBob.send(JSON.stringify({ type: "ping", clientTime: 12345 }));
		const pong = await qBob.nextOfType("pong");
		expect(pong.clientTime).toBe(12345);
		expect(typeof pong.serverTime).toBe("number");

		// Host loads media via URL
		wsAlice.send(
			JSON.stringify({
				type: "set_media",
				media: {
					kind: "url",
					url: "https://example.com/movie.mp4",
					title: "Movie Night",
				},
			}),
		);
		const bobMedia = await qBob.nextOfType("media_update");
		expect((bobMedia.media as { title: string }).title).toBe("Movie Night");

		// Host plays at t=12.5 -> Bob receives playback_update
		wsAlice.send(JSON.stringify({ type: "play", position: 12.5 }));
		const bobPlay = await qBob.nextOfType("playback_update");
		expect(bobPlay.action).toBe("play");
		expect(
			(bobPlay.playback as { playing: boolean; position: number }).playing,
		).toBe(true);
		expect((bobPlay.playback as { position: number }).position).toBe(12.5);

		// Viewer (Bob) tries to pause in host-only mode -> denied
		wsBob.send(JSON.stringify({ type: "pause", position: 15 }));
		const bobErr = await qBob.nextOfType("error");
		expect(bobErr.code).toBe("not_allowed");

		// Host enables everyone control mode
		wsAlice.send(
			JSON.stringify({ type: "set_control_mode", controlMode: "everyone" }),
		);
		const bobUpdatedState = await qBob.nextOfType("room_state");
		expect((bobUpdatedState.room as { controlMode: string }).controlMode).toBe(
			"everyone",
		);

		// Now Bob can seek and Alice receives it
		wsBob.send(JSON.stringify({ type: "seek", position: 42 }));
		const aliceSeek = await qAlice.nextMatch(
			(m) => m.type === "playback_update" && m.action === "seek",
			"alice seek",
		);
		expect(aliceSeek.action).toBe("seek");
		expect((aliceSeek.playback as { position: number }).position).toBe(42);

		// Chat broadcast
		wsBob.send(JSON.stringify({ type: "chat", text: "Grabbing popcorn!" }));
		const aliceChat = await qAlice.nextMatch(
			(m) =>
				m.type === "chat_message" &&
				(m.message as { kind?: string }).kind === "chat",
			"alice chat",
		);
		expect((aliceChat.message as { text: string }).text).toBe(
			"Grabbing popcorn!",
		);

		// Host disconnects -> Bob becomes host
		wsAlice.close(1000);
		const handoff = await qBob.nextMatch(
			(m) => m.type === "participants_update" && m.hostUserId === bob.id,
			"bob host handoff",
		);
		expect(handoff.hostUserId).toBe(bob.id);

		wsBob.close(1000);
	});

	test("parseFfprobeCodecs derives RFC 6381 codec strings and container MIME types", () => {
		const mp4 = parseFfprobeCodecs(
			{
				format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2" },
				streams: [
					{
						index: 0,
						codec_type: "video",
						codec_name: "h264",
						profile: "High",
						level: 40,
						width: 1920,
						height: 1080,
					},
					{
						index: 1,
						codec_type: "audio",
						codec_name: "aac",
						profile: "LC",
					},
				],
			},
			"movie.mp4",
		);
		expect(mp4?.container).toBe("mp4");
		expect(mp4?.mime).toBe('video/mp4; codecs="avc1.640028, mp4a.40.2"');
		expect(mp4?.video[0]?.label).toBe("H.264 High");
		expect(mp4?.audio[0]?.label).toBe("AAC-LC");

		const mkv = parseFfprobeCodecs(
			{
				format: { format_name: "matroska,webm" },
				streams: [
					{
						index: 0,
						codec_type: "video",
						codec_name: "hevc",
						profile: "Main 10",
						level: 120,
						pix_fmt: "yuv420p10le",
					},
					{
						index: 1,
						codec_type: "audio",
						codec_name: "ac3",
					},
				],
			},
			"episode.mkv",
		);
		expect(mkv?.container).toBe("matroska");
		expect(mkv?.mime).toBe('video/x-matroska; codecs="hvc1.2.4.L120.B0, ac-3"');
		expect(mkv?.video[0]?.label).toBe("H.265 / HEVC Main10");
		expect(mkv?.audio[0]?.label).toBe("AC-3");
	});

	test("personal file creates a public URL (or reuses existing) for guest streaming/downloads", async () => {
		const storageDir = mkdtempSync(join(tmpdir(), "fupl-w2g-file-"));
		const prevStorage = process.env.FILEUPLOAD_STORAGE;
		process.env.FILEUPLOAD_STORAGE = storageDir;
		try {
			const h = await makeWsHarness();
			activeHarness = h;

			const alice = await makeUser(h.db, "alice_file", "user");
			const bob = await makeUser(h.db, "bob_file", "user");
			const relPath = "ab/cd/personal.mp4";
			const fullPath = join(storageDir, relPath);
			mkdirSync(join(storageDir, "ab/cd"), { recursive: true });
			const payload = Buffer.from("personal-video-bytes-0123456789");
			writeFileSync(fullPath, payload);
			const sha = createHash("sha256").update(payload).digest("hex");

			h.db.run(
				`INSERT INTO content_blobs (sha256, storage_path, size_bytes, stored_size_bytes, ref_count, created_at)
         VALUES ($sha, $path, $size, $size, 1, $now)`,
				{
					$sha: sha,
					$path: relPath,
					$size: payload.length,
					$now: nowIso(),
				},
			);
			const blobRow = h.db.get<{ id: number }>(
				"SELECT last_insert_rowid() AS id",
			);
			h.db.run(
				`INSERT INTO files (owner_id, directory_id, blob_id, original_filename, storage_path, size_bytes, stored_size_bytes, content_type, encryption_mode, created_at)
         VALUES ($owner, NULL, $blob, 'clip.mp4', $path, $size, $size, 'video/mp4', 'none', $now)`,
				{
					$owner: alice.id,
					$blob: blobRow?.id ?? null,
					$path: relPath,
					$size: payload.length,
					$now: nowIso(),
				},
			);
			const fileRow = h.db.get<{ id: number }>(
				"SELECT last_insert_rowid() AS id",
			);
			const fileId = fileRow?.id ?? 0;

			const aliceAuth = h.signIn(alice.id);
			const createRes = await fetch(`${h.baseUrl}/api/w2g/rooms`, {
				method: "POST",
				headers: {
					Cookie: aliceAuth.cookie,
					"X-CSRF-Token": aliceAuth.csrf,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ control_mode: "everyone" }),
			});
			const { code } = (await createRes.json()) as { code: string };

			const { ws: wsAlice, queue: qAlice } = await connectWs(
				`${h.wsUrl}/api/ws/w2g?code=${code}`,
				aliceAuth.cookie,
			);
			await qAlice.nextMatch((m) => m.type === "room_state", "alice state");

			// First load: no link exists yet -> creates a public link
			wsAlice.send(
				JSON.stringify({
					type: "set_media",
					media: { kind: "file", fileId },
				}),
			);
			const loaded1 = await qAlice.nextMatch(
				(m) => m.type === "media_update",
				"first personal file load",
			);
			const media1 = loaded1.media as {
				kind: string;
				src: string;
				downloadUrl: string;
				shareSlug: string;
			};
			expect(media1.kind).toBe("file");
			expect(media1.shareSlug).toBeTruthy();
			expect(media1.src).toBe(`/api/file/${media1.shareSlug}/raw`);
			expect(media1.downloadUrl).toBe(`/api/file/${media1.shareSlug}/raw`);

			// Unauthenticated guest can stream & range-request via the public URL
			const streamRes = await fetch(`${h.baseUrl}${media1.src}`, {
				headers: { Range: "bytes=0-7" },
			});
			expect(streamRes.status).toBe(206);
			expect(await streamRes.text()).toBe("personal");

			// Second load: reuses the exact same active public link
			wsAlice.send(
				JSON.stringify({
					type: "set_media",
					media: { kind: "file", fileId },
				}),
			);
			const loaded2 = await qAlice.nextMatch(
				(m) => m.type === "media_update",
				"second personal file load",
			);
			const media2 = loaded2.media as { shareSlug: string };
			expect(media2.shareSlug).toBe(media1.shareSlug);
			const linkCount = h.db.get<{ n: number }>(
				"SELECT COUNT(*) AS n FROM links WHERE file_id = $fid",
				{ $fid: fileId },
			);
			expect(linkCount?.n).toBe(1);

			// Another non-master user cannot load Alice's personal file
			const bobAuth = h.signIn(bob.id);
			const { ws: wsBob, queue: qBob } = await connectWs(
				`${h.wsUrl}/api/ws/w2g?code=${code}`,
				bobAuth.cookie,
			);
			await qBob.nextMatch((m) => m.type === "room_state", "bob state");
			wsBob.send(
				JSON.stringify({
					type: "set_media",
					media: { kind: "file", fileId },
				}),
			);
			const denied = await qBob.nextMatch(
				(m) => m.type === "error" && m.code === "invalid_media",
				"bob denied alice file",
			);
			expect(denied.message).toContain("Not entitled");

			wsAlice.close(1000);
			wsBob.close(1000);
		} finally {
			if (prevStorage === undefined) delete process.env.FILEUPLOAD_STORAGE;
			else process.env.FILEUPLOAD_STORAGE = prevStorage;
			rmSync(storageDir, { recursive: true, force: true });
		}
	});

	test("FFmpeg network optimization gate enforces server config and chooses remux vs transcode", async () => {
		// Pure argument builder check: H.264/AAC -> remux (+faststart), HEVC/AC-3 -> transcode
		const mp4Codecs = parseFfprobeCodecs(
			{
				format: { format_name: "mp4" },
				streams: [
					{
						index: 0,
						codec_type: "video",
						codec_name: "h264",
						profile: "High",
					},
					{ index: 1, codec_type: "audio", codec_name: "aac", profile: "LC" },
				],
			},
			"ok.mp4",
		);
		const remux = buildFfmpegOptimizeArgs("/in.mp4", "/out.mp4", mp4Codecs);
		expect(remux.mode).toBe("remux");
		expect(remux.args).toContain("copy");
		expect(remux.args).toContain("+faststart");

		const mkvCodecs = parseFfprobeCodecs(
			{
				format: { format_name: "matroska" },
				streams: [
					{
						index: 0,
						codec_type: "video",
						codec_name: "hevc",
						profile: "Main 10",
						pix_fmt: "yuv420p10le",
					},
					{ index: 1, codec_type: "audio", codec_name: "ac3" },
				],
			},
			"hdr.mkv",
		);
		const transcode = buildFfmpegOptimizeArgs("/in.mkv", "/out.mp4", mkvCodecs);
		expect(transcode.mode).toBe("transcode");
		expect(transcode.args).toContain("libx264");
		expect(transcode.args).toContain("+faststart");

		// Server gate disabled: capabilities reports false and set_media rejects optimizeForNetwork
		const h = await makeWsHarness();
		activeHarness = h;
		h.state.settings.w2gFfmpegOptimize = false;

		const capRes = await fetch(`${h.baseUrl}/api/w2g/capabilities`);
		expect(capRes.status).toBe(200);
		const cap = (await capRes.json()) as {
			ffmpeg_optimize_enabled: boolean;
			ffmpeg_ready: boolean;
		};
		expect(cap.ffmpeg_optimize_enabled).toBe(false);
		expect(cap.ffmpeg_ready).toBe(false);

		const alice = await makeUser(h.db, "alice_gate", "user");
		h.db.run(
			`INSERT INTO files (owner_id, directory_id, original_filename, storage_path, size_bytes, stored_size_bytes, content_type, encryption_mode, created_at)
       VALUES ($owner, NULL, 'clip.mp4', 'ab/cd/clip.mp4', 100, 100, 'video/mp4', 'none', $now)`,
			{ $owner: alice.id, $now: nowIso() },
		);
		const fileId =
			h.db.get<{ id: number }>("SELECT last_insert_rowid() AS id")?.id ?? 0;

		const auth = h.signIn(alice.id);
		const createRes = await fetch(`${h.baseUrl}/api/w2g/rooms`, {
			method: "POST",
			headers: {
				Cookie: auth.cookie,
				"X-CSRF-Token": auth.csrf,
			},
		});
		const { code } = (await createRes.json()) as { code: string };
		const { ws, queue: q } = await connectWs(
			`${h.wsUrl}/api/ws/w2g?code=${code}`,
			auth.cookie,
		);
		await q.nextMatch((m) => m.type === "room_state", "state");

		ws.send(
			JSON.stringify({
				type: "set_media",
				media: { kind: "file", fileId, optimizeForNetwork: true },
			}),
		);
		const err = await q.nextMatch(
			(m) => m.type === "error" && m.code === "invalid_media",
			"ffmpeg gate disabled error",
		);
		expect(String(err.message)).toContain(
			"FFmpeg network optimization is disabled",
		);
		ws.close(1000);
	});

	test("Media Library /api/media/stream/:fileId?optimize=1 enforces the same FFmpeg gate", async () => {
		const storageDir = mkdtempSync(join(tmpdir(), "fupl-lib-opt-"));
		const prevStorage = process.env.FILEUPLOAD_STORAGE;
		process.env.FILEUPLOAD_STORAGE = storageDir;
		try {
			const h = await makeWsHarness();
			activeHarness = h;
			h.state.settings.w2gFfmpegOptimize = false;

			const alice = await makeUser(h.db, "alice_lib_gate", "user");
			const dirId = makeDirectory(h.db, {
				ownerId: alice.id,
				title: "LibGate",
			});
			h.db.run(
				`UPDATE directories SET is_library = 1, library_visibility = 'public', library_published_at = $now WHERE id = $id`,
				{ $now: nowIso(), $id: dirId },
			);
			const dirRow = h.db.get<{ slug: string }>(
				"SELECT slug FROM directories WHERE id = $id",
				{ $id: dirId },
			);

			const relPath = "ef/01/lib.mp4";
			mkdirSync(join(storageDir, "ef/01"), { recursive: true });
			const payload = Buffer.from("library-media-bytes");
			writeFileSync(join(storageDir, relPath), payload);

			h.db.run(
				`INSERT INTO files (owner_id, directory_id, original_filename, storage_path, size_bytes, stored_size_bytes, content_type, encryption_mode, created_at)
         VALUES ($owner, $dir, 'lib.mp4', $path, $size, $size, 'video/mp4', 'none', $now)`,
				{
					$owner: alice.id,
					$dir: dirId,
					$path: relPath,
					$size: payload.length,
					$now: nowIso(),
				},
			);
			const fileId =
				h.db.get<{ id: number }>("SELECT last_insert_rowid() AS id")?.id ?? 0;

			const colRes = await fetch(
				`${h.baseUrl}/api/media/library/${encodeURIComponent(dirRow?.slug ?? "")}`,
			);
			expect(colRes.status).toBe(200);
			const col = (await colRes.json()) as { ffmpeg_optimize_ready?: boolean };
			expect(col.ffmpeg_optimize_ready).toBe(false);

			// Unoptimized stream still works
			const rawRes = await fetch(`${h.baseUrl}/api/media/stream/${fileId}`);
			expect(rawRes.status).toBe(200);

			// Optimized stream is blocked by the gate when disabled
			const optRes = await fetch(
				`${h.baseUrl}/api/media/stream/${fileId}?optimize=1`,
			);
			expect(optRes.status).toBe(403);
		} finally {
			if (prevStorage === undefined) delete process.env.FILEUPLOAD_STORAGE;
			else process.env.FILEUPLOAD_STORAGE = prevStorage;
			rmSync(storageDir, { recursive: true, force: true });
		}
	});
});

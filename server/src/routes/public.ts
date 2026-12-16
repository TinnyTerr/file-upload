import { type Request, Router } from "express";
import type { AppState } from "../appState.ts";
import { recordAudit } from "../audit.ts";
import { touchBlobAccess } from "../cluster/cacheEviction.ts";
import {
	keyScopeOf,
	resolveFileEncryption,
} from "../crypto/effectiveEncryption.ts";
import { sealKdfId } from "../crypto/passwordKey.ts";
import { type FileRow, nowIso, type UserRow } from "../db/rows.ts";
import { recordLinkHit } from "../linkStats.ts";
import { consumeUse, resolveActiveLink } from "../links.ts";
import { getLogger } from "../logging.ts";
import { asyncHandler } from "../middleware/asyncHandler.ts";
import { clientIp, requestProtocol } from "../middleware/auth.ts";
import { BYTES_HEADERS } from "../middleware/securityHeaders.ts";
import { present } from "../present.ts";
import { checkLinkAccess } from "../security/accessLock.ts";
import { COOKIE_NAME } from "../security/sessions.ts";
import { escapeHtml, sendSpa, siteMetaTags } from "../spa.ts";
import { fileHashes } from "../storage/blobs.ts";
import { safeJoin, storageRoot } from "../storage/paths.ts";
import {
	PlaintextUnavailable,
	parseByteRange,
	pipeAsyncChunks,
	plaintextStream,
	plaintextStreamFromSource,
	resolveFileReadSource,
	streamDiskFile,
} from "../storage/streaming.ts";
import { getOrCreateThumbnail, serveCachedJpeg } from "../storage/thumbnail.ts";
import { triggerWebhooks } from "../webhooks.ts";

const log = getLogger("app.public");
const CHUNK = 256 * 1024;

function contentDisposition(
	filename: string,
	type: "attachment" | "inline" = "attachment",
): string {
	const cleaned = [...filename]
		.filter((c) => present(c.codePointAt(0)) >= 0x20)
		.join("");
	const asciiFallback = cleaned
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the ASCII range is deliberate -- non-ASCII must degrade to "?" in the legacy filename param.
		.replace(/[^\x00-\x7F]/g, "?")
		.replace(/"/g, "_")
		.replace(/\\/g, "_");
	const encoded = encodeURIComponent(cleaned);
	return `${type}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

/**
 * Whether a `Range` header asks for the *start* of the file.
 *
 * `/raw` charges the link one use per download, and a chunked or resumed
 * download is many requests for one download. The request covering byte zero is
 * the one that pays: every other range is a continuation of a transfer that has
 * already been accounted for, so it consumes no use, writes no audit row and
 * doesn't re-stamp `last_downloaded_at`.
 *
 * This is only ever consulted for a link with no `max_uses` (see
 * `rangesAllowed`), where `use_count` is a download counter rather than a
 * budget -- so the worst a hand-written `Range: bytes=1-` can do is under-count
 * a stat, never spend a use it should have spent.
 */
function isRangeStart(header: string | undefined): boolean {
	if (!header) return true;
	const m = /^bytes=(\d*)-/.exec(header.trim());
	if (!m) return true;
	return m[1] === "" ? false : Number(m[1]) === 0;
}

/**
 * Range is served only for links with an unlimited use budget.
 *
 * A limited-use link enforces its budget per request, and there is no way to
 * tell "the six parallel chunks of one download" from "six downloads" without
 * inventing a download session. Honouring Range there would either spend the
 * budget six ways or -- if continuations were free -- hand out the whole file
 * for `bytes=1-` at no cost, which is the budget gone entirely. So a
 * limited-use link doesn't advertise `Accept-Ranges` and answers the whole body
 * with a 200, which is what the spec says an ignored Range looks like. Same
 * reasoning as `/preview` refusing limited-use links outright.
 */
function rangesAllowed(link: { max_uses: number | null }): boolean {
	return link.max_uses === null;
}

/** Content types /preview knows how to serve inline. */
function previewableType(contentType: string | null): boolean {
	const ct = (contentType || "").toLowerCase();
	return (
		ct.startsWith("image/") ||
		ct.startsWith("video/") ||
		ct.startsWith("audio/") ||
		ct === "application/pdf" ||
		ct.startsWith("text/")
	);
}

/**
 * Whether `GET /file/:slug/preview` would serve this member's bytes.
 *
 * The gallery (see the public folder page) has to know *before* it renders a
 * `<video>` whether that element will get media or a 403, and only the server
 * knows about the storage transforms. Keep in step with the handler below --
 * this is the same decision, answered ahead of time.
 */
export function previewEligible(
	db: AppState["db"],
	f: FileRow,
	link: { max_uses: number | null },
): boolean {
	if (link.max_uses !== null) return false;
	if (!previewableType(f.content_type)) return false;
	if (f.archived) return false;
	const mode = resolveFileEncryption(db, f).mode;
	// `server` is served here too, gated on the same `?ek=` /raw wants; the
	// server holds no key at all for `client`/`sealed`.
	return mode === "none" || mode === "server";
}

function fileMetaTags(req: Request, state: AppState, slug: string): string {
	const link = resolveActiveLink(state.db, slug);
	if (!link) return "";
	const f = state.db.get<FileRow>("SELECT * FROM files WHERE id = $id", {
		$id: link.file_id,
	});
	if (!f) return "";
	const title = escapeHtml(f.original_filename || "Shared file");
	const desc = escapeHtml(`${f.size_bytes} bytes`);
	const url = escapeHtml(
		`${requestProtocol(state.settings, req)}://${req.get("host")}${req.originalUrl}`,
	);
	const tags = [
		siteMetaTags(),
		`<meta property="og:title" content="${title}">`,
		`<meta property="og:description" content="${desc}">`,
		`<meta property="og:url" content="${url}">`,
		'<meta property="og:type" content="website">',
		`<meta name="twitter:title" content="${title}">`,
		`<meta name="twitter:description" content="${desc}">`,
	];
	const eligible =
		link.max_uses === null &&
		resolveFileEncryption(state.db, f).mode === "none" &&
		!f.compressed &&
		!f.archived;
	const origin = `${requestProtocol(state.settings, req)}://${req.get("host")}`;
	const previewUrl = escapeHtml(`${origin}/api/file/${slug}/preview`);
	// /thumbnail (not /preview) for og:image: it's the size-capped JPEG built
	// for exactly this -- a link-preview crawler that caps its own fetch size
	// must still get something to render, whatever the source file's size is.
	const thumbnailUrl = escapeHtml(`${origin}/api/file/${slug}/thumbnail`);
	let hasImage = false;
	if (eligible && f.content_type.startsWith("image/")) {
		tags.push(`<meta property="og:image" content="${thumbnailUrl}">`);
		hasImage = true;
	} else if (eligible && f.content_type.startsWith("video/")) {
		tags.push(`<meta property="og:video" content="${previewUrl}">`);
		tags.push(
			`<meta property="og:video:type" content="${escapeHtml(f.content_type)}">`,
		);
		// Discord/Slack draw the poster from og:image even on a video card, and
		// a video file is exactly what getOrCreateThumbnail can extract a frame
		// from (storage/thumbnail.ts, ffmpeg).
		tags.push(`<meta property="og:image" content="${thumbnailUrl}">`);
		hasImage = true;
	} else if (eligible && f.content_type.startsWith("audio/")) {
		tags.push(`<meta property="og:audio" content="${previewUrl}">`);
		tags.push(
			`<meta property="og:audio:type" content="${escapeHtml(f.content_type)}">`,
		);
	}
	tags.push(
		`<meta name="twitter:card" content="${hasImage ? "summary_large_image" : "summary"}">`,
	);
	return tags.join("\n");
}

/** Mirrors app/routes/public.py -- no auth required (link slug is the credential). */
export function publicRouter(state: AppState): Router {
	const router = Router();
	const { db } = state;

	router.get("/file/:slug/info", (req, res) => {
		const link = resolveActiveLink(db, req.params.slug);
		if (!link) {
			res.status(404).json({ detail: "not found" });
			return;
		}
		recordLinkHit(state, req, "file", link.id, "view");
		const f = db.get<FileRow>("SELECT * FROM files WHERE id = $id", {
			$id: link.file_id,
		});
		if (!f) {
			res.status(404).json({ detail: "not found" });
			return;
		}

		let uploader: {
			username: string;
			has_avatar: boolean;
			user_id: number;
		} | null = null;
		if (!link.hide_uploader) {
			const owner = db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
				$id: f.owner_id,
			});
			if (owner) {
				uploader = {
					username: owner.username,
					has_avatar: owner.avatar_data !== null,
					user_id: owner.id,
				};
			}
		}

		let alreadySaved = false;
		const cookie = req.cookies?.[COOKIE_NAME] as string | undefined;
		if (cookie) {
			const sessionRow = state.sessionManager.resolve(db, cookie);
			if (sessionRow) {
				const existing = db.get<FileRow>(
					"SELECT * FROM files WHERE owner_id = $uid AND saved_from_file_id = $fid",
					{
						$uid: sessionRow.user_id,
						$fid: f.id,
					},
				);
				alreadySaved = !!existing || f.owner_id === sessionRow.user_id;
			}
		}

		const eff = resolveFileEncryption(db, f);
		res.json({
			filename: f.original_filename,
			size_bytes: f.size_bytes,
			content_type: f.content_type,
			encryption_mode: eff.mode,
			// Tells the download page to ask for a password rather than paste a key.
			password_locked: eff.passwordLocked,
			// Sealed files are decrypted in the browser like client-mode ones. When
			// the key was derived from a password, these say how to rederive it --
			// a salt is not a secret, and the server keeps nothing else (see
			// crypto/passwordKey.ts).
			seal_salt: f.seal_salt
				? Buffer.from(f.seal_salt).toString("base64url")
				: null,
			seal_kdf: f.seal_salt ? sealKdfId() : null,
			compressed: !!f.compressed,
			archived: !!f.archived,
			lifecycle_state: f.lifecycle_state,
			max_uses: link.max_uses,
			use_count: link.use_count,
			expires_at: link.expires_at,
			hashes: fileHashes(db, f),
			uploader,
			already_saved: alreadySaved,
		});
	});

	router.get(
		"/file/:slug/raw",
		asyncHandler(async (req, res) => {
			const link = resolveActiveLink(db, req.params.slug);
			if (!link) {
				res.status(404).json({ detail: "not found" });
				return;
			}
			const f = db.get<FileRow>("SELECT * FROM files WHERE id = $id", {
				$id: link.file_id,
			});
			if (!f) {
				res.status(404).json({ detail: "not found" });
				return;
			}
			// Inheriting files carry no key of their own -- the folder chain above
			// them does (crypto/effectiveEncryption.ts).
			const eff = resolveFileEncryption(db, f);
			const ek = typeof req.query.ek === "string" ? req.query.ek : null;
			// Password-locked links are throttled per slug in here; a random-token
			// link is still just a comparison (security/accessLock.ts).
			const access = checkLinkAccess(
				state,
				keyScopeOf(eff, `file:${f.id}`),
				eff,
				ek,
				{ allowMissingSecret: true },
			);
			if (!access.ok) {
				res.status(access.status).json({ detail: access.detail });
				return;
			}
			const needsDecrypt = eff.mode === "server";
			const needsDecompress = !!(f.compressed || f.archived);
			// A transformed blob has to be reproduced from byte zero, so Range is
			// ignored for it below and the answer is the whole body either way --
			// which makes such a request a download, not a continuation.
			const servesRange =
				rangesAllowed(link) && !needsDecrypt && !needsDecompress;
			const rangeHeader = servesRange ? req.headers.range : undefined;
			const continuation = !isRangeStart(rangeHeader);

			// One download, one use: only the request covering byte zero pays.
			if (!continuation) {
				if (!consumeUse(db, req.params.slug)) {
					res.status(404).json({ detail: "not found" });
					return;
				}
				db.run("UPDATE files SET last_downloaded_at = $now WHERE id = $id", {
					$now: nowIso(),
					$id: f.id,
				});
				recordLinkHit(state, req, "file", link.id, "download");
				recordAudit(db, {
					actor: "anonymous",
					action: "file.downloaded",
					target: `file:${f.id}`,
					ip: clientIp(state, req),
				});
				void triggerWebhooks(state, f.owner_id, "file.downloaded", {
					file_id: f.id,
					original_filename: f.original_filename,
				}).catch((err) => {
					log.warning(
						`webhook dispatch failed file_id=${f.id}: ${err instanceof Error ? err.message : String(err)}`,
					);
				});
			}

			// Validate Range up front against stored_size_bytes so peer failover
			// only pulls the requested byte window when local storage is down.
			const fileSize = f.stored_size_bytes;
			let parsedRange: [number, number] | null = null;
			if (rangeHeader) {
				parsedRange = parseByteRange(rangeHeader, fileSize);
				if (!parsedRange) {
					res
						.status(416)
						.set({
							...BYTES_HEADERS,
							"Accept-Ranges": "bytes",
							"Content-Range": `bytes */${fileSize}`,
						})
						.end();
					return;
				}
			}

			const ac = new AbortController();
			const onResClose = () => ac.abort();
			res.once("close", onResClose);

			const src = await resolveFileReadSource(state, f, {
				range: parsedRange
					? { start: parsedRange[0], end: parsedRange[1] }
					: undefined,
				signal: ac.signal,
			});
			if (src.kind === "unavailable") {
				res.off("close", onResClose);
				res.status(src.status).json({ detail: src.detail });
				return;
			}
			if (src.kind === "disk") {
				touchBlobAccess(db, f.blob_id);
			}

			const baseHeaders: Record<string, string> = {
				...BYTES_HEADERS,
				"Content-Disposition": contentDisposition(f.original_filename),
				...(servesRange ? { "Accept-Ranges": "bytes" } : {}),
			};

			if (needsDecrypt || needsDecompress) {
				let source: AsyncGenerator<Buffer>;
				try {
					source =
						src.kind === "disk"
							? plaintextStream(state, f, src.fullPath)
							: plaintextStreamFromSource(state, f, src.stream.chunks);
				} catch (err) {
					res.off("close", onResClose);
					if (src.kind === "peer") src.stream.abort();
					if (err instanceof PlaintextUnavailable) {
						res.status(503).json({ detail: err.message });
						return;
					}
					throw err;
				}
				res.writeHead(200, {
					...baseHeaders,
					"Content-Type": f.content_type || "application/octet-stream",
					"Content-Length": String(f.size_bytes),
				});
				try {
					await pipeAsyncChunks(
						res,
						source,
						src.kind === "peer" ? src.stream.abort : undefined,
					);
				} catch (err) {
					log.error(
						`raw download stream failed file_id=${f.id}: ${err instanceof Error ? err.message : String(err)}`,
					);
					res.destroy();
				} finally {
					res.off("close", onResClose);
				}
				return;
			}

			res.off("close", onResClose);

			if (src.kind === "peer") {
				if (parsedRange) {
					const [start, end] = parsedRange;
					res.writeHead(206, {
						...baseHeaders,
						"Content-Type": f.content_type,
						"Content-Range": `bytes ${start}-${end}/${fileSize}`,
						"Content-Length": String(end - start + 1),
					});
				} else {
					res.writeHead(200, {
						...baseHeaders,
						"Content-Type": f.content_type,
						"Content-Length": String(fileSize),
					});
				}
				try {
					await pipeAsyncChunks(res, src.stream.chunks, src.stream.abort);
				} catch (err) {
					log.error(
						`raw download peer stream failed file_id=${f.id}: ${err instanceof Error ? err.message : String(err)}`,
					);
					res.destroy();
				}
				return;
			}

			if (parsedRange) {
				const [start, end] = parsedRange;
				res.writeHead(206, {
					...baseHeaders,
					"Content-Type": f.content_type,
					"Content-Range": `bytes ${start}-${end}/${fileSize}`,
					"Content-Length": String(end - start + 1),
				});
				streamDiskFile(state, res, src.fullPath, { start, end });
				return;
			}

			res.writeHead(200, {
				...baseHeaders,
				"Content-Type": f.content_type,
				"Content-Length": String(fileSize),
			});
			streamDiskFile(state, res, src.fullPath, { highWaterMark: CHUNK });
		}),
	);

	router.get(
		"/file/:slug/preview",
		asyncHandler(async (req, res) => {
			const link = resolveActiveLink(db, req.params.slug);
			if (!link) {
				res.status(404).json({ detail: "not found" });
				return;
			}
			if (link.max_uses !== null) {
				res
					.status(403)
					.json({ detail: "limited-use links do not expose previews" });
				return;
			}
			const f = db.get<FileRow>("SELECT * FROM files WHERE id = $id", {
				$id: link.file_id,
			});
			if (!f) {
				res.status(404).json({ detail: "not found" });
				return;
			}
			if (!previewableType(f.content_type)) {
				res.status(403).json({ detail: "preview unavailable" });
				return;
			}
			// Archived bytes are zstd-wrapped on cold storage and need the
			// unarchive path first; /raw is where that conversation happens.
			if (f.archived) {
				res.status(403).json({ detail: "preview unavailable" });
				return;
			}
			const eff = resolveFileEncryption(db, f);
			if (eff.mode === "client" || eff.mode === "sealed") {
				// The server has no key for these -- only the holder of the fragment
				// can turn them back into pixels, and it does that from /raw.
				res.status(403).json({ detail: "preview unavailable" });
				return;
			}
			if (eff.mode === "server") {
				// Same gate /raw applies. The guess counter is keyed on the key
				// scope, never the link slug: /d/:slug/info publishes every member
				// file's slug, so a per-slug counter would hand out one fresh
				// budget per member against the same folder password. Preview
				// consumes no link use, but a limited-use link never reaches here
				// at all (checked above).
				const ek = typeof req.query.ek === "string" ? req.query.ek : null;
				const access = checkLinkAccess(
					state,
					keyScopeOf(eff, `file:${f.id}`),
					eff,
					ek,
					{ allowMissingSecret: true },
				);
				if (!access.ok) {
					res.status(access.status).json({ detail: access.detail });
					return;
				}
			}
			const needsDecrypt = eff.mode === "server";
			const needsDecompress = !!f.compressed;
			const rangeHeader =
				!needsDecrypt && !needsDecompress ? req.headers.range : undefined;
			const declaredSize = f.stored_size_bytes;
			let parsedRange: [number, number] | null = null;
			if (rangeHeader) {
				parsedRange = parseByteRange(rangeHeader, declaredSize);
				if (!parsedRange) {
					res
						.status(416)
						.set({
							...BYTES_HEADERS,
							"Accept-Ranges": "bytes",
							"Content-Range": `bytes */${declaredSize}`,
						})
						.end();
					return;
				}
			}

			const ac = new AbortController();
			const onResClose = () => ac.abort();
			res.once("close", onResClose);

			const src = await resolveFileReadSource(state, f, {
				range: parsedRange
					? { start: parsedRange[0], end: parsedRange[1] }
					: undefined,
				signal: ac.signal,
			});
			if (src.kind === "unavailable") {
				res.off("close", onResClose);
				res.status(src.status).json({ detail: src.detail });
				return;
			}
			if (src.kind === "disk") {
				touchBlobAccess(db, f.blob_id);
			}

			// Anything stored transformed has to be reproduced from byte zero, so
			// it goes out 200-only with no Accept-Ranges -- the same rule the media
			// library's `seekable` flag reports (storage/streaming.ts). Archived
			// files were refused above, so the only compressed layering that can
			// reach here is upload-time ENC(ZSTD(x)).
			if (needsDecrypt || needsDecompress) {
				let source: AsyncGenerator<Buffer>;
				try {
					source =
						src.kind === "disk"
							? plaintextStream(state, f, src.fullPath)
							: plaintextStreamFromSource(state, f, src.stream.chunks);
				} catch (err) {
					res.off("close", onResClose);
					if (src.kind === "peer") src.stream.abort();
					if (err instanceof PlaintextUnavailable) {
						res.status(503).json({ detail: err.message });
						return;
					}
					throw err;
				}
				res.writeHead(200, {
					...BYTES_HEADERS,
					"Content-Type": f.content_type || "application/octet-stream",
					"Content-Disposition": contentDisposition(
						f.original_filename,
						"inline",
					),
					"Content-Length": String(f.size_bytes),
				});
				try {
					await pipeAsyncChunks(
						res,
						source,
						src.kind === "peer" ? src.stream.abort : undefined,
					);
				} catch (err) {
					log.error(
						`preview stream failed file_id=${f.id}: ${err instanceof Error ? err.message : String(err)}`,
					);
					res.destroy();
				} finally {
					res.off("close", onResClose);
				}
				return;
			}

			res.off("close", onResClose);

			const fileSize = src.kind === "disk" ? src.size : declaredSize;
			const headers: Record<string, string> = {
				...BYTES_HEADERS,
				"Accept-Ranges": "bytes",
				// Named so a "save" from the preview keeps the real filename;
				// `inline` because this endpoint exists to be rendered.
				"Content-Disposition": contentDisposition(
					f.original_filename,
					"inline",
				),
			};

			if (src.kind === "peer") {
				if (parsedRange) {
					const [start, end] = parsedRange;
					res.writeHead(206, {
						...headers,
						"Content-Type": f.content_type,
						"Content-Range": `bytes ${start}-${end}/${fileSize}`,
						"Content-Length": String(end - start + 1),
					});
				} else {
					res.writeHead(200, {
						...headers,
						"Content-Type": f.content_type,
						"Content-Length": String(fileSize),
					});
				}
				try {
					await pipeAsyncChunks(res, src.stream.chunks, src.stream.abort);
				} catch (err) {
					log.error(
						`preview peer stream failed file_id=${f.id}: ${err instanceof Error ? err.message : String(err)}`,
					);
					res.destroy();
				}
				return;
			}

			if (parsedRange) {
				const [start, end] = parsedRange;
				res.writeHead(206, {
					...headers,
					"Content-Type": f.content_type,
					"Content-Range": `bytes ${start}-${end}/${fileSize}`,
					"Content-Length": String(end - start + 1),
				});
				streamDiskFile(state, res, src.fullPath, { start, end });
				return;
			}
			res.writeHead(200, {
				...headers,
				"Content-Type": f.content_type,
				"Content-Length": String(fileSize),
			});
			streamDiskFile(state, res, src.fullPath, { highWaterMark: CHUNK });
		}),
	);

	/** Small, size-capped JPEG for og:image -- unlike /preview this never streams the
	 * raw original, so link-preview crawlers (which cap fetch size, e.g. ~8MB on
	 * Discord) can always render it regardless of how large the source file is. */
	router.get(
		"/file/:slug/thumbnail",
		asyncHandler(async (req, res) => {
			const link = resolveActiveLink(db, req.params.slug);
			if (!link) {
				res.status(404).json({ detail: "not found" });
				return;
			}
			// Mirrors /preview's guard -- a limited-use link's thumbnail must not be
			// viewable without consuming a use.
			if (link.max_uses !== null) {
				res
					.status(403)
					.json({ detail: "limited-use links do not expose thumbnails" });
				return;
			}
			const f = db.get<FileRow>("SELECT * FROM files WHERE id = $id", {
				$id: link.file_id,
			});
			if (!f) {
				res.status(404).json({ detail: "not found" });
				return;
			}
			const ct = f.content_type || "";
			if (
				(!ct.startsWith("image/") && !ct.startsWith("video/")) ||
				resolveFileEncryption(db, f).mode !== "none" ||
				f.compressed ||
				f.archived
			) {
				res.status(403).json({ detail: "thumbnail unavailable" });
				return;
			}
			let fullPath: string;
			try {
				fullPath = safeJoin(storageRoot(), f.storage_path);
			} catch {
				res.status(500).json({ detail: "invalid storage path" });
				return;
			}
			const stat = await state.storageAvailability.statPath(fullPath);
			if (!stat) {
				if (state.storageAvailability.isKnownUnavailable()) {
					res.status(503).json({ detail: "storage unavailable" });
					return;
				}
				res.status(500).json({ detail: "file missing from storage" });
				return;
			}
			const thumbPath = await getOrCreateThumbnail(f.id, fullPath, ct);
			if (!thumbPath) {
				res.status(403).json({ detail: "thumbnail unavailable" });
				return;
			}
			serveCachedJpeg(req, res, thumbPath, "public, max-age=86400");
		}),
	);

	return router;
}

/** The page route for a share link, kept out of `publicRouter` deliberately:
 * that router is mounted at `/api` (its `/file/:slug*` data endpoints are
 * meant to live there), but this is the actual browser-facing URL a share
 * link points at, so it must be reachable unprefixed -- see app.ts. */
export function publicPageRouter(state: AppState): Router {
	const router = Router();
	router.get("/file/:slug", (req, res) => {
		sendSpa(res, fileMetaTags(req, state, req.params.slug));
	});
	return router;
}

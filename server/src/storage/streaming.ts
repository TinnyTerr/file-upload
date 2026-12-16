/**
 * Shared read-path helpers for serving a stored file's plaintext bytes.
 *
 * Extracted from routes/public.ts so the media library (routes/media.ts)
 * streams through exactly the same decrypt/decompress logic. The transform
 * order rule (CLAUDE.md "Decrypt/decompress order depends on the producer")
 * lives here and in storage/zip.ts -- keep the two in sync.
 */

import { createReadStream, type Stats, statSync } from "node:fs";
import type { Response } from "express";
import type { AppState } from "../appState.ts";
import {
	fetchBlobFromPeers,
	openBlobStreamFromPeers,
	type PeerBlobStream,
} from "../cluster/blobs.ts";
import { getMasterKey } from "../config.ts";
import { decryptStream, decryptStreamFrom } from "../crypto/aead.ts";
import { resolveFileEncryption } from "../crypto/effectiveEncryption.ts";
import { openBox } from "../crypto/secretbox.ts";
import type { FileRow } from "../db/rows.ts";
import type { Db } from "../db/types.ts";
import { getLogger } from "../logging.ts";
import { decompressGuarded, decompressStream } from "./compress.ts";
import { safeJoin, storageRoot } from "./paths.ts";

const log = getLogger("app.storage.streaming");

export function parseByteRange(
	header: string,
	fileSize: number,
): [number, number] | null {
	const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!m) return null;
	const [, s, e] = m;
	let start: number;
	let end: number;
	if (s) {
		start = Number(s);
		end = e ? Number(e) : fileSize - 1;
		if (end >= fileSize) end = fileSize - 1;
	} else if (e) {
		const suffix = Number(e);
		start = Math.max(0, fileSize - suffix);
		end = fileSize - 1;
	} else {
		return null;
	}
	if (start > end || start >= fileSize) return null;
	return [start, end];
}

/** Read-time cluster failover: if this file is a deduped, content-addressed
 * blob (blob_id set) and the local bytes are missing, try pulling them from
 * any active peer that still has them (see server/src/cluster/blobs.ts).
 * Best-effort and silent on failure -- the caller re-checks existsSync and
 * falls back to its usual "file missing from storage" 500. */
export async function ensureBlobAvailable(
	state: AppState,
	f: FileRow,
	fullPath: string,
): Promise<void> {
	if (!f.blob_id) return;
	const blob = state.db.get<{ stored_sha256: string; transform_key: string }>(
		"SELECT stored_sha256, transform_key FROM content_blobs WHERE id = $id",
		{ $id: f.blob_id },
	);
	if (!blob) return;
	try {
		await fetchBlobFromPeers(state, {
			storedSha256: blob.stored_sha256,
			transformKey: blob.transform_key,
			dest: fullPath,
			blobId: f.blob_id ?? undefined,
		});
	} catch {
		// best-effort -- caller falls back to a 500 if this didn't help
	}
}

export type FileReadSource =
	| { kind: "disk"; fullPath: string; size: number }
	| { kind: "peer"; stream: PeerBlobStream }
	| { kind: "unavailable"; status: 500 | 503; detail: string };

/** Resolves where to read a file's stored bytes from:
 * 1. Local disk (via timeout-bounded async stat).
 * 2. On local miss/I/O error, verifies whether the storage mount itself is
 *    actually available (`reportIoFailure`). If healthy, tries peer-to-disk
 *    failover via `ensureBlobAvailable`.
 * 3. If local storage is unavailable, streams chunks directly through memory
 *    from active cluster peers, or gives up with `503 storage unavailable`. */
export async function resolveFileReadSource(
	state: AppState,
	f: FileRow,
	opts: { range?: { start: number; end: number }; signal?: AbortSignal } = {},
): Promise<FileReadSource> {
	let fullPath: string;
	try {
		fullPath = safeJoin(storageRoot(), f.storage_path);
	} catch {
		return { kind: "unavailable", status: 500, detail: "invalid storage path" };
	}

	if (!state.storageAvailability.isKnownUnavailable()) {
		const st = await state.storageAvailability.statPath(fullPath);
		if (st) {
			return { kind: "disk", fullPath, size: st.size };
		}
		// Local stat missed or failed; check if the storage location itself is
		// actually available before attempting disk failover or giving up.
		const storageOk = await state.storageAvailability.reportIoFailure();
		if (storageOk) {
			await ensureBlobAvailable(state, f, fullPath);
			const st2 = await state.storageAvailability.statPath(fullPath);
			if (st2) {
				return { kind: "disk", fullPath, size: st2.size };
			}
			if (!state.storageAvailability.isKnownUnavailable()) {
				return {
					kind: "unavailable",
					status: 500,
					detail: "file missing from storage",
				};
			}
		}
	}

	// Local storage is unavailable: pull chunks through memory from a peer.
	const blob = f.blob_id
		? state.db.get<{ stored_sha256: string; transform_key: string }>(
				"SELECT stored_sha256, transform_key FROM content_blobs WHERE id = $id",
				{ $id: f.blob_id },
			)
		: undefined;
	if (blob) {
		const peerStream = await openBlobStreamFromPeers(state, {
			storedSha256: blob.stored_sha256,
			transformKey: blob.transform_key,
			range: opts.range,
			signal: opts.signal,
		});
		if (peerStream) {
			log.info(
				`serving file_id=${f.id} via memory from peer ${peerStream.peerUrl} (local storage unavailable)`,
			);
			return { kind: "peer", stream: peerStream };
		}
	}

	return {
		kind: "unavailable",
		status: 503,
		detail: "storage unavailable",
	};
}

/** True when the bytes on disk are already the bytes to send, so the response
 * can advertise `Accept-Ranges` and serve seeks with a plain read at an offset.
 * Anything else has to be decrypted and/or decompressed from byte zero. */
export function isDirectlyStreamable(db: Db, f: FileRow): boolean {
	return (
		resolveFileEncryption(db, f).mode === "none" && !f.compressed && !f.archived
	);
}

/** `ENC(ZSTD(x))` -- the upload-time producer. Decrypt, then decompress.
 *
 * Composed as streams, so nothing is staged on disk and the first plaintext
 * byte leaves as soon as the first ciphertext chunk has been opened. This used
 * to decrypt the whole file into a temp directory before decompressing any of
 * it: a full extra write and read of the file per download, and a time to
 * first byte that scaled with the file rather than being constant. */
export function decompressFromDecrypted(
	path: string,
	originalSize: number,
	key: Buffer,
): AsyncGenerator<Buffer> {
	return decompressGuarded(decryptStream(key, path), originalSize);
}

/** `ZSTD(ENC(x))` -- the archive job's producer. Decompress, then decrypt.
 *
 * The mirror image of the above, and temp-file-free for the same reason:
 * `decryptStreamFrom` reads the container off a byte stream instead of
 * needing it to exist as a file first. */
export function decryptFromDecompressed(
	path: string,
	originalSize: number,
	key: Buffer,
): AsyncGenerator<Buffer> {
	return decryptStreamFrom(key, decompressStream(path, originalSize));
}

export class PlaintextUnavailable extends Error {}

/** Yields a file's plaintext bytes from an arbitrary stored-byte chunk source
 * (either local disk or an in-memory peer stream). Always starts at byte zero. */
export function plaintextStreamFromSource(
	state: AppState,
	f: FileRow,
	rawChunks: AsyncIterable<Buffer>,
): AsyncGenerator<Buffer> {
	// The key may live on an ancestor folder rather than on this row -- see
	// crypto/effectiveEncryption.ts.
	const eff = resolveFileEncryption(state.db, f);
	const needsDecrypt = eff.mode === "server";
	const needsDecompress = !!(f.compressed || f.archived);

	if (f.archived && !f.auto_unarchive_on_download) {
		throw new PlaintextUnavailable(
			"file is archived; contact admin to unarchive",
		);
	}

	if (needsDecrypt) {
		if (!eff.keyBlob) {
			throw new PlaintextUnavailable("encryption key not stored");
		}
		let perFileKey: Buffer;
		try {
			perFileKey = openBox(
				getMasterKey(state.settings),
				Buffer.from(eff.keyBlob),
			);
		} catch {
			throw new PlaintextUnavailable("failed to recover encryption key");
		}
		if (!needsDecompress) return decryptStreamFrom(perFileKey, rawChunks);
		// Compression order mirrors the two possible producers: upload-time
		// compression wraps ENC(ZSTD(x)); the archive job produces ZSTD(ENC(x)).
		return f.archived && !f.compressed
			? decryptStreamFrom(
					perFileKey,
					decompressGuarded(rawChunks, f.size_bytes),
				)
			: decompressGuarded(
					decryptStreamFrom(perFileKey, rawChunks),
					f.size_bytes,
				);
	}

	if (needsDecompress) return decompressGuarded(rawChunks, f.size_bytes);

	// Client-encrypted files reach here too: the ciphertext IS what the client
	// asked for, since only the browser holds the key.
	return passThroughChunks(rawChunks);
}

/** Yields a file's plaintext bytes whatever combination of server-side
 * encryption, upload compression and archival it was stored under. Always
 * starts at byte zero -- callers that need seeking must check
 * `isDirectlyStreamable` first and read the file at an offset instead. */
export function plaintextStream(
	state: AppState,
	f: FileRow,
	fullPath: string,
): AsyncGenerator<Buffer> {
	return plaintextStreamFromSource(state, f, plainFileStream(fullPath, state));
}

async function* passThroughChunks(
	source: AsyncIterable<Buffer>,
): AsyncGenerator<Buffer> {
	for await (const chunk of source) yield chunk;
}

async function* plainFileStream(
	path: string,
	state?: AppState,
): AsyncGenerator<Buffer> {
	const stream = createReadStream(path, { highWaterMark: 256 * 1024 });
	try {
		for await (const chunk of stream) yield chunk as Buffer;
	} catch (err) {
		if (state) void state.storageAvailability.reportIoFailure(err);
		throw err;
	}
}

/** Streams an async chunk iterable to an Express response with backpressure
 * and client-disconnect cleanup. */
export async function pipeAsyncChunks(
	res: Response,
	chunks: AsyncIterable<Buffer>,
	onAbort?: () => void,
): Promise<void> {
	let closed = false;
	const handleClose = () => {
		closed = true;
		onAbort?.();
	};
	res.once("close", handleClose);
	try {
		for await (const chunk of chunks) {
			if (closed || res.destroyed) {
				onAbort?.();
				return;
			}
			if (!res.write(chunk)) {
				await new Promise<void>((resolve) => {
					res.once("drain", resolve);
					res.once("close", resolve);
				});
			}
		}
		if (!closed && !res.destroyed) res.end();
	} finally {
		res.off("close", handleClose);
	}
}

/** Streams a local disk file (or byte range) to `res`, reporting I/O errors
 * to `state.storageAvailability`. */
export function streamDiskFile(
	state: AppState,
	res: Response,
	fullPath: string,
	opts: { start?: number; end?: number; highWaterMark?: number } = {},
): void {
	const stream = createReadStream(fullPath, opts);
	stream.on("error", (err) => {
		void state.storageAvailability.reportIoFailure(err);
		res.destroy();
	});
	res.on("close", () => stream.destroy());
	stream.pipe(res);
}

export function statOrNull(path: string): Stats | null {
	try {
		return statSync(path);
	} catch {
		return null;
	}
}

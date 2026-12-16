import { createWriteStream, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { AppState } from "../appState.ts";
import type { ClusterNodeRow } from "../db/rows.ts";
import { getLogger } from "../logging.ts";
import { isStorageIoError } from "../storage/availability.ts";
import { touchBlobAccess } from "./cacheEviction.ts";
import { ClusterHTTPError, openStream } from "./http.ts";

/** Mirrors app/cluster/blobs.py. */

const log = getLogger("app.cluster.blobs");

const DEFAULT_PEER_HEADER_TIMEOUT_MS = 15_000;
const DEFAULT_PEER_CHUNK_TIMEOUT_MS = 30_000;

export interface PeerBlobStream {
	peerUrl: string;
	status: number;
	contentLength: number | null;
	contentRange: string | null;
	chunks: AsyncGenerator<Buffer>;
	abort: () => void;
}

interface ByteStreamReader {
	read(): Promise<{ done: boolean; value?: Uint8Array }>;
}

function readChunkWithTimeout(
	reader: ByteStreamReader,
	timeoutMs: number,
	onTimeout: () => void,
): Promise<{ done: boolean; value?: Uint8Array }> {
	if (timeoutMs <= 0) return reader.read();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			onTimeout();
			reject(new Error(`peer blob stream stalled after ${timeoutMs}ms`));
		}, timeoutMs);
		timer.unref?.();
		reader.read().then(
			(res) => {
				clearTimeout(timer);
				resolve(res);
			},
			(err) => {
				clearTimeout(timer);
				reject(err);
			},
		);
	});
}

/** Try each active peer in turn for a content-addressed blob, streaming the
 * first hit to `dest`. Returns true on success.
 *
 * Iterating peers (rather than consulting a location registry) keeps
 * failover simple and correct for a small cluster: any peer that still holds
 * the bytes can serve them, so a single downed node never makes a
 * fully-replicated file unavailable. Skips peers whose heartbeat marks them
 * inactive. */
export async function fetchBlobFromPeers(
	state: AppState,
	opts: {
		storedSha256: string;
		transformKey: string;
		dest: string;
		blobId?: number;
	},
): Promise<boolean> {
	if (state.storageAvailability.isKnownUnavailable()) {
		return false;
	}

	const peers = state.db
		.all<ClusterNodeRow>("SELECT * FROM cluster_nodes WHERE active = 1")
		.filter((n) => n.base_url && n.token);
	if (peers.length === 0) return false;

	try {
		mkdirSync(dirname(opts.dest), { recursive: true });
	} catch (err) {
		if (isStorageIoError(err)) {
			await state.storageAvailability.reportIoFailure(err);
		}
		return false;
	}

	for (const peer of peers) {
		const url = `${peer.base_url.replace(/\/$/, "")}/api/cluster/blobs/${opts.storedSha256}?transform=${encodeURIComponent(opts.transformKey)}`;
		let resp: Response;
		try {
			resp = await openStream(url, peer.token, 30_000);
		} catch (err) {
			if (err instanceof ClusterHTTPError) continue;
			throw err;
		}
		const tmp = `${opts.dest}.peer.tmp`;
		try {
			if (!resp.body) throw new Error("empty response body");
			await pipeline(
				Readable.fromWeb(resp.body as never),
				createWriteStream(tmp),
			);
			renameSync(tmp, opts.dest);
			log.info(
				`fetched blob ${opts.storedSha256.slice(0, 12)} from peer ${peer.base_url}`,
			);
			// This node just pulled the bytes in -- count it as a fresh cache
			// entry so cluster/cacheEviction.ts's LRU clock starts now, not at
			// whatever created the (replicated) content_blobs row.
			touchBlobAccess(state.db, opts.blobId);
			return true;
		} catch (err) {
			try {
				unlinkSync(tmp);
			} catch {
				// best-effort
			}
			if (isStorageIoError(err)) {
				const storageOk = await state.storageAvailability.reportIoFailure(err);
				if (!storageOk) return false;
			}
			log.warning(
				`failed streaming blob ${opts.storedSha256.slice(0, 12)} from ${peer.base_url}`,
			);
		}
	}
	return false;
}

/** Stream a content-addressed blob directly through memory from the first
 * active peer that holds it (used when local storage is unavailable so we
 * never touch the local disk). Returns `null` when no peer can serve it. */
export async function openBlobStreamFromPeers(
	state: AppState,
	opts: {
		storedSha256: string;
		transformKey: string;
		range?: { start: number; end: number };
		signal?: AbortSignal;
		headerTimeoutMs?: number;
		chunkTimeoutMs?: number;
	},
): Promise<PeerBlobStream | null> {
	const peers = state.db
		.all<ClusterNodeRow>("SELECT * FROM cluster_nodes WHERE active = 1")
		.filter((n) => n.base_url && n.token);
	if (peers.length === 0) return null;

	const headerTimeoutMs =
		opts.headerTimeoutMs ?? DEFAULT_PEER_HEADER_TIMEOUT_MS;
	const chunkTimeoutMs = opts.chunkTimeoutMs ?? DEFAULT_PEER_CHUNK_TIMEOUT_MS;
	const rangeHeader = opts.range
		? `bytes=${opts.range.start}-${opts.range.end}`
		: undefined;

	for (const peer of peers) {
		if (opts.signal?.aborted) return null;

		const url = `${peer.base_url.replace(/\/$/, "")}/api/cluster/blobs/${opts.storedSha256}?transform=${encodeURIComponent(opts.transformKey)}`;
		const controller = new AbortController();
		const onExternalAbort = () => controller.abort(opts.signal?.reason);
		if (opts.signal) {
			opts.signal.addEventListener("abort", onExternalAbort, { once: true });
		}

		let resp: Response;
		try {
			resp = await openStream(url, peer.token, headerTimeoutMs, {
				range: rangeHeader,
				signal: controller.signal,
			});
		} catch (err) {
			opts.signal?.removeEventListener("abort", onExternalAbort);
			if (err instanceof ClusterHTTPError) continue;
			throw err;
		}

		if (!resp.body) {
			controller.abort();
			opts.signal?.removeEventListener("abort", onExternalAbort);
			continue;
		}

		const reader = resp.body.getReader();
		const rawLen = resp.headers.get("content-length");
		const parsedLen = rawLen !== null ? Number(rawLen) : Number.NaN;
		const contentLength = Number.isFinite(parsedLen) ? parsedLen : null;
		const contentRange = resp.headers.get("content-range");
		const abort = () => {
			controller.abort();
			void reader.cancel().catch(() => {});
		};

		// If we asked for a range and the peer answered 200 (whole blob) instead
		// of 206, slice the requested [start, end] window in memory as it streams.
		const sliceRange = opts.range && resp.status === 200 ? opts.range : null;

		async function* chunks(): AsyncGenerator<Buffer> {
			let offset = 0;
			try {
				for (;;) {
					if (controller.signal.aborted) break;
					const { done, value } = await readChunkWithTimeout(
						reader,
						chunkTimeoutMs,
						() => controller.abort(),
					);
					if (done) break;
					if (!value || value.byteLength === 0) continue;
					const buf = Buffer.from(
						value.buffer,
						value.byteOffset,
						value.byteLength,
					);
					if (!sliceRange) {
						yield buf;
						continue;
					}
					const chunkStart = offset;
					const chunkEnd = offset + buf.length - 1;
					offset += buf.length;
					if (chunkEnd < sliceRange.start) continue;
					if (chunkStart > sliceRange.end) break;
					const from = Math.max(0, sliceRange.start - chunkStart);
					const to = Math.min(buf.length, sliceRange.end - chunkStart + 1);
					if (to > from) yield buf.subarray(from, to);
					if (chunkEnd >= sliceRange.end) break;
				}
			} finally {
				opts.signal?.removeEventListener("abort", onExternalAbort);
				await reader.cancel().catch(() => {});
				controller.abort();
			}
		}

		return {
			peerUrl: peer.base_url,
			status: resp.status,
			contentLength: sliceRange
				? sliceRange.end - sliceRange.start + 1
				: contentLength,
			contentRange,
			chunks: chunks(),
			abort,
		};
	}

	return null;
}

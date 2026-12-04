import { useCallback, useRef, useState } from "react";
import { errorMessage } from "public/src/config/api";
import {
	foldRate,
	isTooLarge,
	nextChunkLength,
	penalizeRate,
	RangeQueue,
	retryLength,
	SizeLimit,
} from "public/src/features/files/lib/chunkPlanner";
import { connectionService } from "../services/connectionService";

export interface TraceRow {
	n: number;
	offset: number;
	length: number;
	seconds: number;
	/** This chunk alone: length / seconds. */
	chunkRate: number;
	/** The running estimate after folding this chunk in. */
	smoothedRate: number;
	/** What the next chunk will be sized to. */
	nextLength: number;
	/** Set when this attempt failed: the error, with the HTTP status if any. */
	error?: string;
}

export interface UploadRun {
	bytes: number;
	seconds: number;
	rows: TraceRow[];
	done: boolean;
}

export interface DownloadRun {
	bytes: number;
	seconds: number;
	firstByteMs: number;
}

/** Random bytes, built from one 1 MiB block so the proxy can't compress them. */
function randomBlob(bytes: number): Blob {
	const block = new Uint8Array(new ArrayBuffer(1024 * 1024));
	for (let o = 0; o < block.length; o += 65536) {
		crypto.getRandomValues(block.subarray(o, o + 65536));
	}
	const parts: Uint8Array<ArrayBuffer>[] = [];
	let left = bytes;
	while (left > 0) {
		const n = Math.min(block.length, left);
		parts.push(block.subarray(0, n));
		left -= n;
	}
	return new Blob(parts);
}

const TRACE_KEEP = 200;
/** Matches uploadCore's CHUNK_RETRIES. */
const CHUNK_RETRIES = 3;

function delay(ms: number) {
	return new Promise((r) => setTimeout(r, ms));
}

/** Runs the connection probes. One at a time; starting one cancels the last. */
export function useConnectionTest() {
	const [pings, setPings] = useState<number[]>([]);
	const [download, setDownload] = useState<DownloadRun | null>(null);
	const [upload, setUpload] = useState<UploadRun | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const controller = useRef<AbortController | null>(null);

	const run = useCallback(
		async (label: string, task: (signal: AbortSignal) => Promise<void>) => {
			controller.current?.abort();
			const ctl = new AbortController();
			controller.current = ctl;
			setBusy(label);
			setError(null);
			try {
				await task(ctl.signal);
			} catch (err) {
				if (!ctl.signal.aborted) setError(errorMessage(err));
			} finally {
				if (controller.current === ctl) {
					controller.current = null;
					setBusy(null);
				}
			}
		},
		[],
	);

	const runPing = useCallback(
		() =>
			run("ping", async (signal) => {
				const samples: number[] = [];
				setPings([]);
				for (let i = 0; i < 5; i++) {
					samples.push(await connectionService.ping(signal));
					setPings([...samples]);
				}
			}),
		[run],
	);

	const runDownload = useCallback(
		(bytes: number) =>
			run("download", async (signal) => {
				setDownload(await connectionService.download(bytes, signal));
			}),
		[run],
	);

	/** The same sizing loop as a real chunked upload, minus encryption and
	 * finalize: the chunks are discarded by the server, so only the link is
	 * being measured. */
	const runUpload = useCallback(
		(bytes: number, concurrency: number) =>
			run("upload", async (signal) => {
				const payload = randomBlob(bytes);
				const queue = new RangeQueue(bytes, []);
				const rows: TraceRow[] = [];
				let rate: number | null = null;
				const limit = new SizeLimit();
				const started = performance.now();
				const publish = (done: boolean) =>
					setUpload({
						bytes,
						seconds: (performance.now() - started) / 1000,
						rows: rows.slice(-TRACE_KEEP),
						done,
					});
				publish(false);

				const worker = async () => {
					for (;;) {
						if (signal.aborted) throw new DOMException("aborted", "AbortError");
						const next = queue.take(
							nextChunkLength(rate, undefined, limit.ceiling),
						);
						if (!next) return;
						const { offset } = next;
						let { length } = next;
						let attempt = 0;
						for (;;) {
							const t0 = performance.now();
							try {
								await connectionService.uploadChunk(
									length,
									payload.slice(offset, offset + length),
									signal,
								);
							} catch (err) {
								if (signal.aborted) throw err;
								// Same reaction as a real upload: a 413 caps the size,
								// anything else halves the rate; either way retry smaller.
								if (isTooLarge(err)) {
									limit.tooLarge(length);
								} else {
									rate = penalizeRate(rate, length);
								}
								rows.push({
									n: rows.length + 1,
									offset,
									length,
									seconds: (performance.now() - t0) / 1000,
									chunkRate: 0,
									smoothedRate: rate ?? 0,
									nextLength: nextChunkLength(rate, undefined, limit.ceiling),
									error: errorMessage(err),
								});
								publish(false);
								const shrunk = retryLength(length, rate, limit.ceiling);
								// A 413 that shrinks the chunk is the limit search making
								// progress, so it costs no retry.
								const searching = isTooLarge(err) && shrunk < length;
								if (!searching && ++attempt >= CHUNK_RETRIES) throw err;
								if (shrunk < length) {
									queue.giveBack(offset + shrunk, length - shrunk);
									length = shrunk;
								}
								await delay(300 * Math.max(1, attempt));
								continue;
							}
							const seconds = (performance.now() - t0) / 1000;
							rate = foldRate(rate, { bytes: length, seconds });
							limit.landed(length);
							rows.push({
								n: rows.length + 1,
								offset,
								length,
								seconds,
								chunkRate: seconds > 0 ? length / seconds : 0,
								smoothedRate: rate,
								nextLength: nextChunkLength(rate, undefined, limit.ceiling),
							});
							break;
						}
						publish(false);
					}
				};

				await Promise.all(
					Array.from({ length: Math.max(1, concurrency) }, worker),
				);
				publish(true);
			}),
		[run],
	);

	const cancel = useCallback(() => controller.current?.abort(), []);

	return {
		pings,
		download,
		upload,
		busy,
		error,
		runPing,
		runDownload,
		runUpload,
		cancel,
	};
}

/**
 * Watch Together FFmpeg network-optimization gate.
 *
 * When opted in (and allowed by `W2G_FFMPEG_OPTIMIZE` + an installed `ffmpeg`
 * binary), remuxes already-compatible H.264/AAC files with `-movflags +faststart`
 * (moving the MP4 `moov` atom to the beginning for instant progressive seeking)
 * or transcodes incompatible containers/codecs to a web-optimized H.264/AAC MP4.
 *
 * Outputs are cached under `<thumbnailRoot>/w2g-optimized/` and deduplicated
 * via a single-flight map so concurrent callers share one ffmpeg run.
 */

import { createHash, randomBytes } from "node:crypto";
import {
	createReadStream,
	existsSync,
	mkdirSync,
	renameSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { getLogger } from "../logging.ts";
import type { MediaCodecProfile } from "../storage/codecProbe.ts";
import { thumbnailRoot } from "../storage/paths.ts";

const log = getLogger("app.watch.optimize");

const FFMPEG_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes cap

export type OptimizeMode = "remux" | "transcode";

export interface OptimizedMediaResult {
	outputPath: string;
	mode: OptimizeMode;
	sizeBytes: number;
	sha256: string;
}

export type OptimizeOutcome =
	| ({ ok: true } & OptimizedMediaResult)
	| { ok: false; message: string };

const WEB_H264_PROFILES = new Set([
	"Constrained Baseline",
	"Baseline",
	"Main",
	"High",
]);

const WEB_MP4_AUDIO = new Set(["aac", "mp3", "opus"]);

/** Returns true when the probed stream can be losslessly remuxed into a
 * faststart MP4 without re-encoding video or audio. */
export function canRemuxForNetwork(codecs: MediaCodecProfile | null): boolean {
	if (!codecs) return false;
	const v = codecs.video[0];
	const a = codecs.audio[0];
	if (v) {
		if (v.codecName !== "h264") return false;
		if (v.bitDepth && v.bitDepth > 8) return false;
		if (v.profile && !WEB_H264_PROFILES.has(v.profile)) return false;
	}
	if (a && !WEB_MP4_AUDIO.has(a.codecName)) return false;
	return Boolean(v || a);
}

/** Pure builder for the ffmpeg argument list (exported for unit testing). */
export function buildFfmpegOptimizeArgs(
	inputPath: string,
	outputPath: string,
	codecs: MediaCodecProfile | null,
): { mode: OptimizeMode; args: string[] } {
	if (canRemuxForNetwork(codecs)) {
		return {
			mode: "remux",
			args: [
				"-y",
				"-i",
				inputPath,
				"-map",
				"0:v:0?",
				"-map",
				"0:a:0?",
				"-c",
				"copy",
				"-movflags",
				"+faststart",
				"-f",
				"mp4",
				outputPath,
			],
		};
	}

	return {
		mode: "transcode",
		args: [
			"-y",
			"-i",
			inputPath,
			"-map",
			"0:v:0?",
			"-map",
			"0:a:0?",
			"-c:v",
			"libx264",
			"-preset",
			"veryfast",
			"-crf",
			"23",
			"-pix_fmt",
			"yuv420p",
			"-vf",
			"scale='min(1920,iw)':-2",
			"-c:a",
			"aac",
			"-b:a",
			"128k",
			"-ac",
			"2",
			"-movflags",
			"+faststart",
			"-f",
			"mp4",
			outputPath,
		],
	};
}

let cachedFfmpegAvailable: boolean | null = null;

/** Checks whether the `ffmpeg` binary is available on PATH. */
export function isFfmpegAvailable(): boolean {
	if (cachedFfmpegAvailable === null) {
		cachedFfmpegAvailable = Bun.which("ffmpeg") !== null;
	}
	return cachedFfmpegAvailable;
}

/** Directory where cached network-optimized MP4s are written. */
export function w2gOptimizeCacheDir(): string {
	return join(thumbnailRoot(), "w2g-optimized");
}

function sanitizeKey(raw: string): string {
	return raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 96);
}

async function sha256File(path: string): Promise<string> {
	const hash = createHash("sha256");
	await new Promise<void>((resolve, reject) => {
		const stream = createReadStream(path);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("end", () => resolve());
		stream.on("error", reject);
	});
	return hash.digest("hex");
}

const inflight = new Map<string, Promise<OptimizeOutcome>>();

/** Runs (or reuses a cached) FFmpeg network-optimized MP4 for `inputPath`. */
export function optimizeMediaForNetwork(
	inputPath: string,
	cacheKey: string,
	codecs: MediaCodecProfile | null,
): Promise<OptimizeOutcome> {
	const safeKey = sanitizeKey(cacheKey);
	const existing = inflight.get(safeKey);
	if (existing) return existing;

	const run = runOptimize(inputPath, safeKey, codecs).finally(() => {
		inflight.delete(safeKey);
	});
	inflight.set(safeKey, run);
	return run;
}

async function runOptimize(
	inputPath: string,
	safeKey: string,
	codecs: MediaCodecProfile | null,
): Promise<OptimizeOutcome> {
	if (!isFfmpegAvailable()) {
		return {
			ok: false,
			message: "ffmpeg is not installed on this server",
		};
	}

	const dir = w2gOptimizeCacheDir();
	mkdirSync(dir, { recursive: true });
	const { mode } = buildFfmpegOptimizeArgs(inputPath, "", codecs);
	const finalPath = join(dir, `${safeKey}-${mode}.mp4`);

	if (existsSync(finalPath)) {
		try {
			const sizeBytes = statSync(finalPath).size;
			if (sizeBytes > 0) {
				const sha256 = await sha256File(finalPath);
				return { ok: true, outputPath: finalPath, mode, sizeBytes, sha256 };
			}
		} catch {
			// Fall through to regenerate.
		}
	}

	const tmpPath = join(
		dir,
		`.${safeKey}-${randomBytes(4).toString("hex")}.tmp.mp4`,
	);
	const { args } = buildFfmpegOptimizeArgs(inputPath, tmpPath, codecs);

	let proc: ReturnType<typeof Bun.spawn>;
	try {
		proc = Bun.spawn(["ffmpeg", ...args], {
			stdout: "ignore",
			stderr: "pipe",
		});
	} catch (err) {
		return {
			ok: false,
			message: `Failed to start ffmpeg: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	const timer = setTimeout(() => {
		try {
			proc.kill();
		} catch {
			// ignore
		}
	}, FFMPEG_TIMEOUT_MS);

	try {
		const [stderrText, exitCode] = await Promise.all([
			new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
			proc.exited,
		]);
		if (exitCode !== 0 || !existsSync(tmpPath)) {
			try {
				if (existsSync(tmpPath)) unlinkSync(tmpPath);
			} catch {
				// ignore
			}
			const tail = stderrText.trim().split("\n").slice(-2).join(" ");
			log.warning(
				`w2g ffmpeg optimize failed key=${safeKey} mode=${mode} exit=${exitCode}: ${tail}`,
			);
			return {
				ok: false,
				message: "FFmpeg network optimization failed for this file",
			};
		}

		renameSync(tmpPath, finalPath);
		const sizeBytes = statSync(finalPath).size;
		const sha256 = await sha256File(finalPath);
		log.info(
			`w2g ffmpeg optimized key=${safeKey} mode=${mode} bytes=${sizeBytes}`,
		);
		return { ok: true, outputPath: finalPath, mode, sizeBytes, sha256 };
	} catch (err) {
		try {
			if (existsSync(tmpPath)) unlinkSync(tmpPath);
		} catch {
			// ignore
		}
		return {
			ok: false,
			message: `FFmpeg optimization error: ${err instanceof Error ? err.message : String(err)}`,
		};
	} finally {
		clearTimeout(timer);
	}
}

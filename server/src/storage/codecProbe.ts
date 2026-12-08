/**
 * Probing utility that inspects a media file with `ffprobe` and derives
 * RFC 6381 codec strings, container MIME types, and human-readable codec labels
 * so browsers can test playability before/during streaming in Watch Together.
 */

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

interface FfprobeStream {
	index: number;
	codec_type: string;
	codec_name: string;
	profile?: string;
	level?: number;
	pix_fmt?: string;
	bits_per_raw_sample?: string;
	width?: number;
	height?: number;
}

interface FfprobeOutput {
	streams?: FfprobeStream[];
	format?: { format_name?: string };
}

const PROBE_TIMEOUT_MS = 10_000;

const MIME_SUB: Record<string, string> = {
	webm: "webm",
	mp4: "mp4",
	ogg: "ogg",
	matroska: "x-matroska",
	mov: "mp4",
};

const pad2 = (n: number) => String(n).padStart(2, "0");
const hex2 = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");

const bitDepth = (s: FfprobeStream): number =>
	Number(s.bits_per_raw_sample) ||
	Number(s.pix_fmt?.match(/(\d+)(?:le|be)$/)?.[1]) ||
	8;

const streamLevel = (s: FfprobeStream): number | undefined =>
	s.level && s.level > 0 ? s.level : undefined;

type CodecHit = [label: string | null, codecString: string | null];

/** h264: [label, profile_idc hex, constraint flags hex] */
const H264_PROFILES: Record<string, [string | null, string, string]> = {
	"Constrained Baseline": ["H.264 Baseline", "42", "E0"],
	Baseline: ["H.264 Baseline", "42", "00"],
	Main: ["H.264 Main", "4D", "40"],
	High: ["H.264 High", "64", "00"],
	"High 10": ["H.264 High 10", "6E", "00"],
	"High 4:2:2": ["H.264 High 4:2:2", "7A", "00"],
	"High 4:4:4 Predictive": ["H.264 High 4:4:4", "F4", "00"],
	Extended: ["H.264 Extended", "58", "00"],
};

function mapVideoCodec(s: FfprobeStream): CodecHit {
	const prof = s.profile ?? "";
	const bits = bitDepth(s);
	switch (s.codec_name) {
		case "h264": {
			const p = H264_PROFILES[prof];
			if (!p) return [null, null];
			return [p[0], `avc1.${p[1]}${p[2]}${hex2(streamLevel(s) ?? 31)}`];
		}
		case "hevc": {
			const p =
				prof === "Main"
					? (["H.265 / HEVC Main", 1, 6] as const)
					: prof === "Main 10"
						? (["H.265 / HEVC Main10", 2, 4] as const)
						: null;
			if (!p) return [null, null];
			return [p[0], `hvc1.${p[1]}.${p[2]}.L${streamLevel(s) ?? 93}.B0`];
		}
		case "vp8":
			return ["VP8", "vp8"];
		case "vp9": {
			const pn = Number(prof.match(/\d/)?.[0] ?? 0);
			const label =
				pn === 0 && bits === 8
					? "VP9 Profile 0"
					: pn === 2 && bits === 10
						? "VP9 Profile 2 (10-bit)"
						: null;
			return [
				label,
				`vp09.${pad2(pn)}.${pad2(streamLevel(s) ?? 10)}.${pad2(bits)}`,
			];
		}
		case "av1": {
			const pn = prof === "High" ? 1 : prof === "Professional" ? 2 : 0;
			const label =
				pn === 0 && bits === 8
					? "AV1 Main 8-bit"
					: pn === 0 && bits === 10
						? "AV1 Main 10-bit"
						: null;
			return [label, `av01.${pn}.${pad2(streamLevel(s) ?? 8)}M.${pad2(bits)}`];
		}
		case "theora":
			return ["Theora", "theora"];
		case "mpeg4":
			return ["MPEG-4 Part 2", "mp4v.20.8"];
		default:
			return [null, null];
	}
}

function mapAudioCodec(s: FfprobeStream, container: string): CodecHit {
	const prof = s.profile ?? "";
	switch (s.codec_name) {
		case "aac":
			if (prof === "HE-AACv2") return ["HE-AACv2", "mp4a.40.29"];
			if (prof === "HE-AAC") return ["HE-AAC", "mp4a.40.5"];
			if (prof === "LC") return ["AAC-LC", "mp4a.40.2"];
			return ["AAC", "mp4a.40.2"];
		case "mp3":
			return ["MP3", "mp3"];
		case "opus":
			return [
				container === "mp4"
					? "Opus (MP4)"
					: container === "ogg"
						? "Opus (Ogg)"
						: "Opus (WebM)",
				"opus",
			];
		case "vorbis":
			return ["Vorbis", "vorbis"];
		case "flac":
			return [container === "mp4" ? "FLAC (MP4)" : "FLAC", "flac"];
		case "alac":
			return ["ALAC", "alac"];
		case "ac3":
			return ["AC-3", "ac-3"];
		case "eac3":
			return ["E-AC-3", "ec-3"];
		case "pcm_mulaw":
			return ["G.711 µ-law", null];
		case "pcm_alaw":
			return ["G.711 A-law", null];
		default:
			return s.codec_name.startsWith("pcm_")
				? ["WAV / PCM", "1"]
				: [null, null];
	}
}

/** Pure parser for ffprobe JSON output (exported for unit testing). */
export function parseFfprobeCodecs(
	info: FfprobeOutput,
	filenameHint = "",
): MediaCodecProfile | null {
	const streams = info.streams ?? [];
	const fmtName = info.format?.format_name ?? "";
	if (!fmtName && streams.length === 0) return null;

	const ext = filenameHint.split(".").pop()?.toLowerCase() ?? "";
	const container = fmtName.includes("matroska")
		? ext === "webm"
			? "webm"
			: "matroska"
		: fmtName.includes("mp4")
			? "mp4"
			: fmtName.split(",")[0] || ext || "mp4";

	const video: CodecTrackInfo[] = [];
	const audio: CodecTrackInfo[] = [];

	for (const s of streams) {
		if (s.codec_type === "video") {
			// Skip attached cover art (e.g. mjpeg/png album art streams).
			if (s.codec_name === "mjpeg" || s.codec_name === "png") continue;
			const [label, codecString] = mapVideoCodec(s);
			video.push({
				index: s.index,
				codecName: s.codec_name,
				label,
				codecString,
				profile: s.profile ?? null,
				width: s.width,
				height: s.height,
				bitDepth: bitDepth(s),
			});
		} else if (s.codec_type === "audio") {
			const [label, codecString] = mapAudioCodec(s, container);
			audio.push({
				index: s.index,
				codecName: s.codec_name,
				label,
				codecString,
				profile: s.profile ?? null,
			});
		}
	}

	const sub = MIME_SUB[container] ?? container;
	const primaryVideo = video[0];
	const primaryAudio = audio[0];
	const baseType = primaryVideo ? `video/${sub}` : `audio/${sub}`;

	const codecs: string[] = [];
	if (primaryVideo?.codecString) codecs.push(primaryVideo.codecString);
	if (primaryAudio?.codecString) codecs.push(primaryAudio.codecString);

	const mime =
		codecs.length > 0 ? `${baseType}; codecs="${codecs.join(", ")}"` : baseType;
	const videoMime = primaryVideo
		? primaryVideo.codecString
			? `video/${sub}; codecs="${primaryVideo.codecString}"`
			: `video/${sub}`
		: null;
	const audioMime = primaryAudio
		? primaryAudio.codecString
			? `audio/${sub}; codecs="${primaryAudio.codecString}"`
			: `audio/${sub}`
		: null;

	return { container, mime, videoMime, audioMime, video, audio };
}

/** Cache probed codec profiles by file path to avoid repeated ffprobe spawns. */
const probeCache = new Map<string, MediaCodecProfile | null>();

/** Runs `ffprobe` on a local media file and returns its codec profile, or null
 * if `ffprobe` is unavailable or fails. */
export async function probeMediaCodecs(
	fullPath: string,
	filenameHint?: string,
): Promise<MediaCodecProfile | null> {
	const cacheKey = `${fullPath}::${filenameHint ?? ""}`;
	if (probeCache.has(cacheKey)) {
		return probeCache.get(cacheKey) ?? null;
	}

	let proc: ReturnType<typeof Bun.spawn>;
	try {
		proc = Bun.spawn(
			[
				"ffprobe",
				"-v",
				"error",
				"-print_format",
				"json",
				"-show_streams",
				"-show_format",
				fullPath,
			],
			{ stdout: "pipe", stderr: "ignore" },
		);
	} catch {
		return null;
	}

	const timer = setTimeout(() => proc.kill(), PROBE_TIMEOUT_MS);
	try {
		const [text, exitCode] = await Promise.all([
			new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
			proc.exited,
		]);
		if (exitCode !== 0 || !text.trim()) {
			probeCache.set(cacheKey, null);
			return null;
		}
		const parsed = JSON.parse(text) as FfprobeOutput;
		const profile = parseFfprobeCodecs(parsed, filenameHint ?? fullPath);
		probeCache.set(cacheKey, profile);
		return profile;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

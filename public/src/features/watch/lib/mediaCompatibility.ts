/**
 * Client-side media playability checker adapted from `/Users/lm/Documents/cap/probes.js`.
 * Evaluates a server-probed `MediaCodecProfile` against `HTMLMediaElement.canPlayType`,
 * `MediaSource.isTypeSupported`, `navigator.mediaCapabilities.decodingInfo`, and
 * WebCodecs `VideoDecoder` / `AudioDecoder` (including hardware-decode detection).
 */

import type { MediaCodecProfile } from "../types";

export interface TrackSupportResult {
	supported: boolean | null;
	label: string | null;
	codecString: string | null;
	canPlayType: string;
	mse: string;
	mediaCapabilities: string;
	decoder: string;
	hwAccelerated: boolean | null;
	smooth: boolean | null;
}

export interface MediaCompatibilityReport {
	status: "playable" | "partial" | "unsupported" | "unknown";
	container: string;
	video: TrackSupportResult | null;
	audio: TrackSupportResult | null;
	warnings: string[];
}

function isPositive(s: string): boolean {
	return /^(yes|probably|maybe)/.test(s);
}

function checkCanPlay(
	el: HTMLMediaElement | null,
	mime: string | null,
): string {
	if (!el || !mime) return "n/a";
	try {
		return el.canPlayType(mime) || "no";
	} catch {
		return "no";
	}
}

function checkMse(mime: string | null): string {
	if (!mime) return "n/a";
	const g = globalThis as unknown as {
		MediaSource?: { isTypeSupported?: (m: string) => boolean };
		ManagedMediaSource?: { isTypeSupported?: (m: string) => boolean };
		WebKitMediaSource?: { isTypeSupported?: (m: string) => boolean };
	};
	const M = g.MediaSource ?? g.ManagedMediaSource ?? g.WebKitMediaSource;
	if (!M?.isTypeSupported) return "no api";
	try {
		return M.isTypeSupported(mime) ? "yes" : "no";
	} catch {
		return "no";
	}
}

async function checkMediaCaps(
	kind: "video" | "audio",
	mime: string | null,
	dims?: { width?: number; height?: number },
): Promise<{ text: string; smooth: boolean | null; hw: boolean | null }> {
	if (!mime || !navigator.mediaCapabilities?.decodingInfo) {
		return { text: "n/a", smooth: null, hw: null };
	}
	const cfg: MediaDecodingConfiguration =
		kind === "video"
			? {
					type: "file",
					video: {
						contentType: mime,
						width: dims?.width || 1920,
						height: dims?.height || 1080,
						bitrate: 5_000_000,
						framerate: 30,
					},
				}
			: {
					type: "file",
					audio: {
						contentType: mime,
						channels: "2",
						bitrate: 128_000,
						samplerate: 48_000,
					},
				};
	try {
		const r = await navigator.mediaCapabilities.decodingInfo(cfg);
		if (!r.supported) return { text: "no", smooth: false, hw: false };
		const text = ["yes", r.smooth && "smooth", r.powerEfficient && "hw"]
			.filter(Boolean)
			.join(" ");
		return {
			text,
			smooth: Boolean(r.smooth),
			hw: Boolean(r.powerEfficient),
		};
	} catch {
		return { text: "err", smooth: null, hw: null };
	}
}

async function checkWebCodecs(
	kind: "video" | "audio",
	codec: string | null,
	dims?: { width?: number; height?: number },
): Promise<{ text: string; hw: boolean | null }> {
	if (!codec) return { text: "n/a", hw: null };
	const g = globalThis as unknown as {
		VideoDecoder?: {
			isConfigSupported: (
				cfg: Record<string, unknown>,
			) => Promise<{ supported?: boolean }>;
		};
		AudioDecoder?: {
			isConfigSupported: (
				cfg: Record<string, unknown>,
			) => Promise<{ supported?: boolean }>;
		};
	};
	const D = kind === "video" ? g.VideoDecoder : g.AudioDecoder;
	if (!D?.isConfigSupported) return { text: "no api", hw: null };

	const cfg: Record<string, unknown> =
		kind === "video"
			? {
					codec,
					codedWidth: dims?.width || 1920,
					codedHeight: dims?.height || 1080,
				}
			: {
					codec,
					sampleRate: codec === "ulaw" || codec === "alaw" ? 8000 : 48000,
					numberOfChannels: codec === "ulaw" || codec === "alaw" ? 1 : 2,
				};
	if (codec === "flac") {
		cfg.description = new Uint8Array(
			[0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34].concat(new Array(34).fill(0)),
		);
	}
	if (codec === "vorbis") {
		cfg.description = new Uint8Array([2, 30, 0].concat(new Array(64).fill(0)));
	}
	try {
		const r = await D.isConfigSupported(cfg);
		if (!r.supported) return { text: "no", hw: false };
		if (kind === "video") {
			try {
				const hw = await D.isConfigSupported({
					...cfg,
					hardwareAcceleration: "prefer-hardware",
				});
				return {
					text: hw.supported ? "yes hw" : "yes sw",
					hw: Boolean(hw.supported),
				};
			} catch {
				return { text: "yes", hw: null };
			}
		}
		return { text: "yes", hw: null };
	} catch {
		return { text: "err", hw: null };
	}
}

export async function checkMediaCompatibility(
	profile: MediaCodecProfile | null | undefined,
): Promise<MediaCompatibilityReport | null> {
	if (!profile || typeof document === "undefined") return null;

	const videoEl = document.createElement("video");
	const audioEl = document.createElement("audio");

	const primaryVideo = profile.video[0] ?? null;
	const primaryAudio = profile.audio[0] ?? null;

	let videoResult: TrackSupportResult | null = null;
	if (primaryVideo) {
		const canPlay = checkCanPlay(videoEl, profile.videoMime);
		const mse = checkMse(profile.videoMime);
		const caps = await checkMediaCaps("video", profile.videoMime, {
			width: primaryVideo.width,
			height: primaryVideo.height,
		});
		const wc = await checkWebCodecs("video", primaryVideo.codecString, {
			width: primaryVideo.width,
			height: primaryVideo.height,
		});
		const supported =
			isPositive(canPlay) ||
			isPositive(mse) ||
			isPositive(caps.text) ||
			isPositive(wc.text);
		videoResult = {
			supported,
			label: primaryVideo.label ?? primaryVideo.codecName.toUpperCase(),
			codecString: primaryVideo.codecString,
			canPlayType: canPlay,
			mse,
			mediaCapabilities: caps.text,
			decoder: wc.text,
			hwAccelerated: wc.hw ?? caps.hw,
			smooth: caps.smooth,
		};
	}

	let audioResult: TrackSupportResult | null = null;
	if (primaryAudio) {
		const canPlay = checkCanPlay(audioEl, profile.audioMime);
		const mse = checkMse(profile.audioMime);
		const caps = await checkMediaCaps("audio", profile.audioMime);
		const wc = await checkWebCodecs("audio", primaryAudio.codecString);
		const supported =
			isPositive(canPlay) ||
			isPositive(mse) ||
			isPositive(caps.text) ||
			isPositive(wc.text);
		audioResult = {
			supported,
			label: primaryAudio.label ?? primaryAudio.codecName.toUpperCase(),
			codecString: primaryAudio.codecString,
			canPlayType: canPlay,
			mse,
			mediaCapabilities: caps.text,
			decoder: wc.text,
			hwAccelerated: null,
			smooth: caps.smooth,
		};
	}

	const warnings: string[] = [];
	if (profile.container === "matroska") {
		const mkvSupport = checkCanPlay(videoEl, profile.mime);
		if (!isPositive(mkvSupport)) {
			warnings.push(
				"Matroska (.mkv) containers are not natively supported in this browser.",
			);
		}
	}
	if (videoResult && videoResult.supported === false) {
		warnings.push(
			`Video codec (${videoResult.label}) is not supported by this browser.`,
		);
	}
	if (audioResult && audioResult.supported === false) {
		warnings.push(
			`Audio codec (${audioResult.label}) may not play in this browser.`,
		);
	}

	let status: MediaCompatibilityReport["status"] = "unknown";
	if (videoResult && audioResult) {
		if (
			videoResult.supported &&
			audioResult.supported &&
			warnings.length === 0
		) {
			status = "playable";
		} else if (!videoResult.supported) {
			status = "unsupported";
		} else {
			status = "partial";
		}
	} else if (videoResult) {
		status =
			videoResult.supported && warnings.length === 0
				? "playable"
				: !videoResult.supported
					? "unsupported"
					: "partial";
	} else if (audioResult) {
		status = audioResult.supported ? "playable" : "unsupported";
	}

	return {
		status,
		container: profile.container,
		video: videoResult,
		audio: audioResult,
		warnings,
	};
}

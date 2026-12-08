/**
 * Local file SHA-256 verification for pre-downloaded Watch Together media.
 * Uses Web Crypto (`crypto.subtle.digest`) where available (HTTPS / localhost)
 * and falls back cleanly with size comparison when hashing isn't possible.
 */

const MAX_IN_MEMORY_HASH_BYTES = 1.5 * 1024 * 1024 * 1024; // 1.5 GiB

export type LocalFileHashResult =
	| { status: "matched"; sha256: string }
	| { status: "mismatch"; sha256: string; reason: string }
	| { status: "hashed_unverified"; sha256: string }
	| { status: "unavailable"; reason: string; sizeMatches: boolean | null };

function bufferToHex(buf: ArrayBuffer): string {
	const bytes = new Uint8Array(buf);
	let out = "";
	for (const b of bytes) {
		out += b.toString(16).padStart(2, "0");
	}
	return out;
}

export async function hashAndVerifyLocalFile(
	file: File,
	expected: { sha256?: string | null; sizeBytes?: number | null },
): Promise<LocalFileHashResult> {
	const sizeMatches =
		typeof expected.sizeBytes === "number" && expected.sizeBytes > 0
			? file.size === expected.sizeBytes
			: null;

	// Fast fail on size mismatch before hashing a multi-hundred-MB file.
	if (sizeMatches === false) {
		return {
			status: "mismatch",
			sha256: "",
			reason: "File size does not match the room's media.",
		};
	}

	if (typeof crypto === "undefined" || !crypto.subtle) {
		return {
			status: "unavailable",
			reason: "SHA-256 verification requires HTTPS (secure context).",
			sizeMatches,
		};
	}

	if (file.size > MAX_IN_MEMORY_HASH_BYTES) {
		return {
			status: "unavailable",
			reason: "File is larger than 1.5 GiB; skipped in-browser SHA-256 hash.",
			sizeMatches,
		};
	}

	try {
		const buf = await file.arrayBuffer();
		const digest = await crypto.subtle.digest("SHA-256", buf);
		const sha256 = bufferToHex(digest);
		if (!expected.sha256) {
			return { status: "hashed_unverified", sha256 };
		}
		if (sha256.toLowerCase() === expected.sha256.toLowerCase()) {
			return { status: "matched", sha256 };
		}
		return {
			status: "mismatch",
			sha256,
			reason: "SHA-256 hash does not match the room's file.",
		};
	} catch {
		return {
			status: "unavailable",
			reason: "Unable to hash this file in the browser.",
			sizeMatches,
		};
	}
}

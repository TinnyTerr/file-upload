import { api, apiPath } from "public/src/config/api";
import { pollFinalize } from "public/src/lib/finalizePoll";

export interface DropboxLink {
	id: number;
	token: string;
	url: string;
	upload_url: string;
	target_directory_id: number | null;
	expires_at: string;
}

export interface DropboxInfo {
	status: string;
	target_directory_id: number | null;
	expires_at: string | null;
	name: string | null;
	unlimited: boolean;
	password_required: boolean;
}

/** An owner-side row from `GET /dropbox-links`. `token`/`url` are only
 * present for persistent boxes. */
export interface DropboxSummary {
	id: number;
	name: string | null;
	target_directory_id: number | null;
	target_directory_title: string | null;
	unlimited: boolean;
	has_password: boolean;
	active: boolean;
	expires_at: string | null;
	created_at: string;
	upload_count: number;
	bytes_received: number;
	last_used_at: string | null;
	token: string | null;
	url: string | null;
}

export interface DropboxReceived {
	id: number;
	file_id: number | null;
	original_filename: string;
	size: number;
	ip: string | null;
	created_at: string;
}

const PASSWORD_HEADER = "X-Dropbox-Password";

interface DropboxChunkedInit {
	upload_id: string;
	chunk_size: number;
	num_chunks: number;
	total: number;
	received: number[];
}

export interface DropboxUploadProgress {
	phase: "uploading" | "finalizing";
	percent: number;
}

const CHUNKED_THRESHOLD = 80 * 1024 * 1024;
const MAX_CONCURRENT_CHUNKS = 2;
const CHUNK_RETRIES = 3;

/**
 * The recipient-facing share URL. The backend's own `/dropbox/{token}` returns
 * JSON and there is no SPA shell route for it, so we host the upload page at `/`
 * (the only always-SPA path) with the token in a query param.
 */
export function receiveUrl(token: string): string {
	return `${window.location.origin}/?receive=${encodeURIComponent(token)}`;
}

/** Append the password as a URL fragment (`#pw=`). Fragments never reach the
 * server or its logs; the upload page reads it so the uploader needn't type it. */
export function withPassword(url: string, password: string): string {
	return `${url.replace(/#.*$/, "")}#pw=${encodeURIComponent(password)}`;
}

/** The password carried in the current page's fragment, if any. */
export function passwordFromHash(hash: string): string {
	const m = /(?:^#|&)pw=([^&]*)/.exec(hash);
	if (!m) return "";
	try {
		return decodeURIComponent(m[1]);
	} catch {
		return "";
	}
}

export const dropboxService = {
	create: (body: {
		expires_in_seconds?: number;
		target_directory_id?: number | null;
		unlimited?: boolean;
		name?: string;
		password?: string;
	}) => api.post<DropboxLink>("/dropbox-links", { json: body }),

	list: () => api.get<DropboxSummary[]>("/dropbox-links"),

	received: (id: number) =>
		api.get<DropboxReceived[]>(`/dropbox-links/${id}/uploads`),

	update: (
		id: number,
		body: { name?: string | null; active?: boolean; password?: string | null },
	) => api.patch<{ status: string }>(`/dropbox-links/${id}`, { json: body }),

	remove: (id: number) =>
		api.delete<{ status: string }>(`/dropbox-links/by-id/${id}`),

	cancel: (token: string) =>
		api.delete<{ status: string }>(
			`/dropbox-links/${encodeURIComponent(token)}`,
		),

	info: (token: string) => api.get<DropboxInfo>(`/dropbox/${token}`),

	upload: (
		token: string,
		file: File,
		originalFilename: string,
		onProgress?: (progress: DropboxUploadProgress) => void,
		password?: string,
	) =>
		file.size >= CHUNKED_THRESHOLD
			? chunkedDropboxUpload(
					token,
					file,
					originalFilename,
					onProgress,
					password,
				)
			: singleDropboxUpload(
					token,
					file,
					originalFilename,
					onProgress,
					password,
				),
};

function singleDropboxUpload(
	token: string,
	file: File,
	originalFilename: string,
	onProgress?: (progress: DropboxUploadProgress) => void,
	password?: string,
) {
	/**
	 * Public one-file upload to a dropbox token. No auth/CSRF — the token is the
	 * credential. Uses XHR for upload-progress events.
	 */
	return new Promise<{ file_id: number; slug: string }>((resolve, reject) => {
		const fd = new FormData();
		fd.append("file", file, originalFilename);
		fd.append("original_filename", originalFilename);
		const xhr = new XMLHttpRequest();
		// apiPath, not a bare path: every backend route lives under /api/*, and a
		// POST outside that namespace misses the SPA fallback (GET-only) and 404s.
		xhr.open("POST", apiPath(`/dropbox/${encodeURIComponent(token)}/upload`));
		if (password) xhr.setRequestHeader(PASSWORD_HEADER, password);
		xhr.upload.onprogress = (e) => {
			if (!e.lengthComputable || !onProgress) return;
			const sent = Math.round((e.loaded / e.total) * 100);
			onProgress(
				sent >= 100
					? { phase: "finalizing", percent: 99 }
					: { phase: "uploading", percent: sent },
			);
		};
		xhr.onload = () => {
			if (xhr.status >= 200 && xhr.status < 300) {
				try {
					resolve(JSON.parse(xhr.responseText));
				} catch {
					reject(new Error("invalid server response"));
				}
			} else {
				let detail = `HTTP ${xhr.status}`;
				try {
					const d = JSON.parse(xhr.responseText).detail;
					detail = typeof d === "string" ? d : JSON.stringify(d);
				} catch {
					/* ignore */
				}
				reject(new Error(detail));
			}
		};
		xhr.onerror = () => reject(new Error("network error"));
		xhr.send(fd);
	});
}

async function chunkedDropboxUpload(
	token: string,
	file: File,
	originalFilename: string,
	onProgress?: (progress: DropboxUploadProgress) => void,
	password?: string,
): Promise<{ file_id: number; slug: string }> {
	const encoded = encodeURIComponent(token);
	const init = await api.post<DropboxChunkedInit>(
		`/dropbox/${encoded}/upload/init`,
		{
			json: {
				original_filename: originalFilename,
				total_size: file.size,
				content_type: file.type || undefined,
			},
			headers: password ? { [PASSWORD_HEADER]: password } : undefined,
		},
	);
	const { upload_id, chunk_size, num_chunks } = init;
	const done = new Set<number>(init.received ?? []);
	const report = () =>
		onProgress?.({
			phase: "uploading",
			percent: Math.round((done.size / num_chunks) * 100),
		});
	report();

	const pending = Array.from({ length: num_chunks }, (_, i) => i).filter(
		(i) => !done.has(i),
	);
	let cursor = 0;

	async function worker() {
		while (cursor < pending.length) {
			const index = pending[cursor++];
			const start = index * chunk_size;
			const chunk = file.slice(start, Math.min(start + chunk_size, file.size));
			let attempt = 0;
			for (;;) {
				try {
					await api.post(`/dropbox/${encoded}/upload/chunk`, {
						query: { upload_id, index },
						body: chunk,
						headers: { "Content-Type": "application/octet-stream" },
					});
					break;
				} catch (err) {
					if (++attempt >= CHUNK_RETRIES) throw err;
					await delay(300 * attempt);
				}
			}
			done.add(index);
			report();
		}
	}

	await Promise.all(
		Array.from(
			{ length: Math.min(MAX_CONCURRENT_CHUNKS, pending.length) },
			worker,
		),
	);
	onProgress?.({ phase: "finalizing", percent: 100 });
	// Polled rather than awaited once — a large upload's finalize outlives any
	// proxy request timeout, and the receive link is spent by the time it
	// succeeds, so a naive retry used to come back 410. See lib/finalizePoll.ts.
	return pollFinalize(() =>
		api.post<{ file_id: number; slug: string }>(
			`/dropbox/${encoded}/upload/finalize`,
			{ json: { upload_id } },
		),
	);
}

function delay(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

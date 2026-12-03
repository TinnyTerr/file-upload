import busboy from "busboy";
import { Router } from "express";
import type { AppState } from "../appState.ts";
import { recordAudit } from "../audit.ts";
import {
	type FileRow,
	isSyntheticEmail,
	nowIso,
	publicUserEmail,
	syntheticEmailFor,
	type UserRow,
} from "../db/rows.ts";
import { syncBetterAuthUser } from "../db/sqlite.ts";
import { asyncHandler } from "../middleware/asyncHandler.ts";
import { clientIp, requireSession } from "../middleware/auth.ts";
import { requireActiveUser } from "../middleware/deps.ts";
import { ensurePermissions } from "../permissions.ts";
import { present } from "../present.ts";
import { isDiscordEnabled } from "../security/betterAuth.ts";
import { requireCsrf } from "../security/csrf.ts";
import { hashPassword } from "../security/passwords.ts";
import { COOKIE_NAME } from "../security/sessions.ts";
import { releaseBlob, unlinkQueued } from "../storage/blobs.ts";
import { deleteThumbnail } from "../storage/thumbnail.ts";
import { userHasPassword, verifyUserPassword } from "./auth.ts";
import { purgeOauthForUser } from "./oauth.ts";

interface SumRow {
	total: number | null;
}
interface IdRow {
	id: number;
}
interface ProviderRow {
	provider_id: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ALLOWED_AVATAR_TYPES = new Set([
	"image/jpeg",
	"image/png",
	"image/gif",
	"image/webp",
]);
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

function sniffImageType(data: Buffer): string {
	if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])))
		return "image/jpeg";
	if (
		data
			.subarray(0, 8)
			.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
	)
		return "image/png";
	const gifHeader = data.subarray(0, 6).toString("ascii");
	if (gifHeader === "GIF87a" || gifHeader === "GIF89a") return "image/gif";
	if (
		data.subarray(0, 4).toString("ascii") === "RIFF" &&
		data.subarray(8, 12).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}
	return "application/octet-stream";
}

function linkedOauthProviders(db: AppState["db"], userId: number): string[] {
	return db
		.all<ProviderRow>(
			"SELECT DISTINCT provider_id FROM auth_accounts WHERE user_id = $id AND provider_id != 'credential'",
			{ $id: userId },
		)
		.map((r) => r.provider_id);
}

/** Purges every file, directory, link, and API key owned by userId. Returns
 * physical paths to unlink after the surrounding transaction commits. */
function purgeUserData(state: AppState, userId: number): Array<string | null> {
	const { db } = state;
	const paths: Array<string | null> = [];

	const dirIds = db
		.all<IdRow>("SELECT id FROM directories WHERE owner_id = $id", {
			$id: userId,
		})
		.map((r) => r.id);
	const files = db.all<FileRow>("SELECT * FROM files WHERE owner_id = $id", {
		$id: userId,
	});
	for (const dirId of dirIds) {
		files.push(
			...db.all<FileRow>("SELECT * FROM files WHERE directory_id = $id", {
				$id: dirId,
			}),
		);
	}
	const uniqueFiles = [...new Map(files.map((f) => [f.id, f])).values()];

	for (const f of uniqueFiles) {
		db.run(
			"UPDATE files SET saved_from_file_id = NULL WHERE saved_from_file_id = $id",
			{ $id: f.id },
		);
		db.run("UPDATE remote_upload_jobs SET file_id = NULL WHERE file_id = $id", {
			$id: f.id,
		});
		db.run(
			"DELETE FROM link_hits WHERE link_kind = 'file' AND link_id IN (SELECT id FROM links WHERE file_id = $id)",
			{ $id: f.id },
		);
		db.run("DELETE FROM links WHERE file_id = $id", { $id: f.id });
		if (f.directory_id !== null) {
			db.run(
				"UPDATE directories SET total_bytes = MAX(0, COALESCE(total_bytes, 0) - $dec) WHERE id = $id",
				{ $dec: f.size_bytes ?? 0, $id: f.directory_id },
			);
		}
	}
	for (const f of uniqueFiles) {
		paths.push(releaseBlob(db, f));
		deleteThumbnail(f.id);
		db.run("DELETE FROM files WHERE id = $id", { $id: f.id });
	}

	for (const dirId of dirIds) {
		db.run(
			"UPDATE directories SET parent_directory_id = NULL WHERE parent_directory_id = $id",
			{ $id: dirId },
		);
	}
	for (const dirId of dirIds) {
		db.run(
			"DELETE FROM link_hits WHERE link_kind = 'dir' AND link_id IN (SELECT id FROM directory_links WHERE directory_id = $id)",
			{ $id: dirId },
		);
		db.run("DELETE FROM directory_links WHERE directory_id = $id", {
			$id: dirId,
		});
		db.run("DELETE FROM dropbox_upload_links WHERE target_directory_id = $id", {
			$id: dirId,
		});
		db.run("DELETE FROM directory_collaborators WHERE directory_id = $id", {
			$id: dirId,
		});
		db.run("DELETE FROM directories WHERE id = $id", { $id: dirId });
	}

	db.run(
		"UPDATE directory_collaborators SET invited_by_id = NULL WHERE invited_by_id = $id",
		{ $id: userId },
	);
	db.run("DELETE FROM dropbox_upload_links WHERE owner_id = $id", {
		$id: userId,
	});
	db.run("DELETE FROM directory_collaborators WHERE user_id = $id", {
		$id: userId,
	});
	db.run("DELETE FROM remote_upload_jobs WHERE owner_id = $id", {
		$id: userId,
	});
	db.run("DELETE FROM api_keys WHERE owner_id = $id", { $id: userId });
	db.run("DELETE FROM torrent_jobs WHERE owner_id = $id", { $id: userId });
	db.run("DELETE FROM media_play_keys WHERE user_id = $id", { $id: userId });
	purgeOauthForUser(state, userId);

	return paths;
}

/** Account self-service surface, mounted at /api/account. */
export function accountRouter(state: AppState): Router {
	const router = Router();
	const { db } = state;

	router.post(
		"/change-credentials",
		requireSession(state),
		requireCsrf,
		asyncHandler(async (req, res) => {
			const {
				new_username: newUsername,
				current_password: currentPassword,
				new_password: newPassword,
				email: providedEmail,
			} = req.body ?? {};
			const sessionRow = present(req.sessionRow);
			const user = db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
				$id: sessionRow.user_id,
			});
			if (!user) {
				res.status(401).json({ detail: "not authenticated" });
				return;
			}

			const hasPw = userHasPassword(state, user.id);
			if (hasPw) {
				if (
					typeof currentPassword !== "string" ||
					!(await verifyUserPassword(state, user.id, currentPassword))
				) {
					res.status(401).json({ detail: "invalid current password" });
					return;
				}
			}

			const username =
				typeof newUsername === "string" ? newUsername.trim() : user.username;
			if (!username) {
				res.status(400).json({ detail: "new username is required" });
				return;
			}
			const existing = db.get<UserRow>(
				"SELECT * FROM users WHERE username = $u",
				{ $u: username },
			);
			if (existing && existing.id !== user.id) {
				res.status(409).json({ detail: "username taken" });
				return;
			}

			let nextPasswordHash = user.password_hash;
			const changingPassword =
				typeof newPassword === "string" && newPassword.length > 0;
			if (changingPassword || user.must_change_credentials) {
				if (typeof newPassword !== "string" || newPassword.length < 12) {
					res.status(400).json({ detail: "new password too short" });
					return;
				}
				nextPasswordHash = await hashPassword(newPassword);
			}

			let nextEmail = user.email;
			let nextSynthetic = user.email_is_synthetic;
			if (providedEmail !== undefined) {
				const oauthProviders = linkedOauthProviders(db, user.id);
				const rawEmail =
					typeof providedEmail === "string"
						? providedEmail.trim().toLowerCase()
						: "";
				if (oauthProviders.length > 0 && rawEmail !== publicUserEmail(user)) {
					res.status(409).json({
						detail:
							"email is derived from your connected OAuth provider and cannot be edited manually",
					});
					return;
				}
				if (rawEmail === "") {
					nextEmail = syntheticEmailFor(user.uid ?? user.id);
					nextSynthetic = 1;
				} else {
					if (!EMAIL_RE.test(rawEmail) || isSyntheticEmail(rawEmail)) {
						res.status(400).json({ detail: "invalid email address" });
						return;
					}
					const emailTaken = db.get<{ id: number }>(
						"SELECT id FROM users WHERE LOWER(email) = $e AND id != $id",
						{ $e: rawEmail, $id: user.id },
					);
					if (emailTaken) {
						res.status(409).json({ detail: "email already in use" });
						return;
					}
					nextEmail = rawEmail;
					nextSynthetic = 0;
				}
			}

			const actor = user.username;
			const now = nowIso();
			db.run(
				`UPDATE users
            SET username = $u,
                display_username = $u,
                name = $u,
                email = $email,
                email_is_synthetic = $synthetic,
                password_hash = $h,
                must_change_credentials = 0,
                updated_at = $now
          WHERE id = $id`,
				{
					$u: username,
					$email: nextEmail,
					$synthetic: nextSynthetic,
					$h: nextPasswordHash,
					$now: now,
					$id: user.id,
				},
			);
			syncBetterAuthUser(db, user.id);

			db.run(
				"DELETE FROM auth_sessions WHERE user_id = $id AND token != $tok",
				{
					$id: user.id,
					$tok: sessionRow.token,
				},
			);
			db.run("DELETE FROM sessions WHERE user_id = $id", {
				$id: user.id,
			});
			recordAudit(db, {
				actor,
				action: "account.credentials_changed",
				target: `user:${user.id}`,
				ip: clientIp(state, req),
			});
			res.json({ status: "updated" });
		}),
	);

	router.patch(
		"/email",
		requireSession(state),
		requireCsrf,
		requireActiveUser(state),
		asyncHandler(async (req, res) => {
			const user = present(req.currentUser);
			const { email: providedEmail, current_password: currentPassword } =
				req.body ?? {};
			if (userHasPassword(state, user.id)) {
				if (
					typeof currentPassword !== "string" ||
					!(await verifyUserPassword(state, user.id, currentPassword))
				) {
					res.status(401).json({ detail: "invalid current password" });
					return;
				}
			}
			const oauthProviders = linkedOauthProviders(db, user.id);
			if (oauthProviders.length > 0) {
				res.status(409).json({
					detail:
						"email is derived from your connected OAuth provider and cannot be edited manually",
				});
				return;
			}
			const rawEmail =
				typeof providedEmail === "string"
					? providedEmail.trim().toLowerCase()
					: "";
			let nextEmail: string;
			let nextSynthetic: number;
			if (!rawEmail) {
				nextEmail = syntheticEmailFor(user.uid ?? user.id);
				nextSynthetic = 1;
			} else {
				if (!EMAIL_RE.test(rawEmail) || isSyntheticEmail(rawEmail)) {
					res.status(400).json({ detail: "invalid email address" });
					return;
				}
				const emailTaken = db.get<{ id: number }>(
					"SELECT id FROM users WHERE LOWER(email) = $e AND id != $id",
					{ $e: rawEmail, $id: user.id },
				);
				if (emailTaken) {
					res.status(409).json({ detail: "email already in use" });
					return;
				}
				nextEmail = rawEmail;
				nextSynthetic = 0;
			}
			db.run(
				`UPDATE users
            SET email = $email,
                email_is_synthetic = $synthetic,
                email_verified = 0,
                updated_at = $now
          WHERE id = $id`,
				{
					$email: nextEmail,
					$synthetic: nextSynthetic,
					$now: nowIso(),
					$id: user.id,
				},
			);
			recordAudit(db, {
				actor: user.username,
				action: "account.email_updated",
				target: `user:${user.id}`,
				ip: clientIp(state, req),
			});
			res.json({
				status: "updated",
				email: nextSynthetic ? null : nextEmail,
			});
		}),
	);

	router.get("/me", requireActiveUser(state), (req, res) => {
		const user = present(req.currentUser);
		const perm = ensurePermissions(db, user.id, {
			master: user.role === "master",
		});
		const used =
			db.get<SumRow>(
				"SELECT SUM(size_bytes) as total FROM files WHERE owner_id = $id",
				{ $id: user.id },
			)?.total ?? 0;
		const oauthProviders = linkedOauthProviders(db, user.id);
		res.json({
			id: user.id,
			username: user.username,
			email: publicUserEmail(user),
			email_verified: !user.email_is_synthetic && !!user.email_verified,
			email_managed_by_oauth: oauthProviders.length > 0,
			has_password: userHasPassword(state, user.id),
			oauth_providers: oauthProviders,
			discord_enabled: isDiscordEnabled(state),
			role: user.role,
			has_avatar: user.avatar_data !== null,
			quota_bytes: perm.quota_bytes,
			max_file_bytes: perm.max_file_bytes,
			used_bytes: used,
			can_upload: !!perm.can_upload,
			can_use_api_keys: !!perm.can_use_api_keys,
			can_upload_client_encrypted: !!perm.can_upload_client_encrypted,
			can_delete: !!perm.can_delete,
			can_regenerate_links: !!perm.can_regenerate_links,
			can_delete_links: !!perm.can_delete_links,
			can_create_directories: !!perm.can_create_directories,
			can_manage_lifecycle: !!perm.can_manage_lifecycle,
			can_view_admin: !!perm.can_view_admin,
			can_manage_users: !!perm.can_manage_users,
			can_manage_storage: !!perm.can_manage_storage,
			can_manage_api_keys: !!perm.can_manage_api_keys,
			can_manage_cluster: !!perm.can_manage_cluster,
			can_use_torrents: !!perm.can_use_torrents,
			can_watch_media: !!perm.can_watch_media,
			require_mfa: !!perm.require_mfa,
			require_passkey: !!perm.require_passkey,
		});
	});

	router.post(
		"/avatar",
		requireSession(state),
		requireCsrf,
		requireActiveUser(state),
		(req, res) => {
			const bb = busboy({
				headers: req.headers,
				limits: { fileSize: AVATAR_MAX_BYTES + 1, files: 1 },
			});
			let handled = false;
			let sawFile = false;

			bb.on("file", (_name, stream, info) => {
				sawFile = true;
				const ct = present(
					(info.mimeType || "").toLowerCase().split(";")[0],
				).trim();
				if (!ALLOWED_AVATAR_TYPES.has(ct)) {
					handled = true;
					res.status(415).json({
						detail: `unsupported image type: ${ct}. Allowed: jpeg, png, gif, webp`,
					});
					stream.resume();
					req.unpipe(bb);
					return;
				}
				const chunks: Buffer[] = [];
				let truncated = false;
				stream.on("data", (chunk: Buffer) => {
					chunks.push(chunk);
				});
				stream.on("limit", () => {
					truncated = true;
				});
				stream.on("end", () => {
					if (handled) return;
					if (truncated) {
						handled = true;
						res.status(413).json({ detail: "avatar must be ≤ 2 MiB" });
						return;
					}
					const data = Buffer.concat(chunks);
					if (data.length === 0) {
						handled = true;
						res.status(400).json({ detail: "empty file" });
						return;
					}
					const detected = sniffImageType(data);
					if (!ALLOWED_AVATAR_TYPES.has(detected)) {
						handled = true;
						res
							.status(415)
							.json({ detail: "file does not match a supported image format" });
						return;
					}
					const sessionRow = present(req.sessionRow);
					const user = db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
						$id: sessionRow.user_id,
					});
					if (!user) {
						handled = true;
						res.status(401).json({ detail: "not authenticated" });
						return;
					}
					db.run(
						"UPDATE users SET avatar_data = $data, avatar_content_type = $ct WHERE id = $id",
						{
							$data: data,
							$ct: detected,
							$id: user.id,
						},
					);
					recordAudit(db, {
						actor: user.username,
						action: "account.avatar_updated",
						target: `user:${user.id}`,
						ip: clientIp(state, req),
					});
					handled = true;
					res.json({ status: "updated" });
				});
			});
			bb.on("close", () => {
				if (!handled && !sawFile) {
					res.status(400).json({ detail: "no file uploaded" });
				}
			});
			req.pipe(bb);
		},
	);

	router.delete(
		"/avatar",
		requireSession(state),
		requireCsrf,
		requireActiveUser(state),
		(req, res) => {
			const sessionRow = present(req.sessionRow);
			const user = db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
				$id: sessionRow.user_id,
			});
			if (!user) {
				res.status(401).json({ detail: "not authenticated" });
				return;
			}
			db.run(
				"UPDATE users SET avatar_data = NULL, avatar_content_type = NULL WHERE id = $id",
				{ $id: user.id },
			);
			recordAudit(db, {
				actor: user.username,
				action: "account.avatar_removed",
				target: `user:${user.id}`,
				ip: clientIp(state, req),
			});
			res.json({ status: "removed" });
		},
	);

	router.get("/avatar/:userId", (req, res) => {
		const user = db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
			$id: req.params.userId,
		});
		if (!user || user.avatar_data === null) {
			res.status(404).json({ detail: "no avatar" });
			return;
		}
		res.set("Cache-Control", "private, max-age=60");
		res.type(user.avatar_content_type ?? "image/jpeg");
		res.send(Buffer.from(user.avatar_data));
	});

	router.post(
		"/reset",
		requireSession(state),
		requireCsrf,
		requireActiveUser(state),
		asyncHandler(async (req, res) => {
			const { current_password: currentPassword, confirm } = req.body ?? {};
			const sessionRow = present(req.sessionRow);
			const user = db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
				$id: sessionRow.user_id,
			});
			if (!user) {
				res.status(401).json({ detail: "not authenticated" });
				return;
			}
			if (userHasPassword(state, user.id)) {
				if (
					typeof currentPassword !== "string" ||
					!(await verifyUserPassword(state, user.id, currentPassword))
				) {
					res.status(401).json({ detail: "invalid password" });
					return;
				}
			} else if (confirm !== "RESET") {
				res.status(400).json({ detail: "type RESET to confirm" });
				return;
			}
			let paths: Array<string | null> = [];
			db.transaction(() => {
				paths = purgeUserData(state, user.id);
				recordAudit(db, {
					actor: user.username,
					action: "account.reset",
					target: `user:${user.id}`,
					ip: clientIp(state, req),
				});
			});
			unlinkQueued(paths);
			res.json({ status: "reset" });
		}),
	);

	router.delete(
		"/",
		requireSession(state),
		requireCsrf,
		requireActiveUser(state),
		asyncHandler(async (req, res) => {
			const { current_password: currentPassword, confirm } = req.body ?? {};
			const sessionRow = present(req.sessionRow);
			const user = db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
				$id: sessionRow.user_id,
			});
			if (!user) {
				res.status(401).json({ detail: "not authenticated" });
				return;
			}
			if (userHasPassword(state, user.id)) {
				if (
					typeof currentPassword !== "string" ||
					!(await verifyUserPassword(state, user.id, currentPassword))
				) {
					res.status(401).json({ detail: "invalid password" });
					return;
				}
			} else if (confirm !== "DELETE") {
				res.status(400).json({ detail: "type DELETE to confirm" });
				return;
			}
			if (user.role === "master") {
				const masterCount = present(
					db.get<{ n: number }>(
						"SELECT COUNT(*) as n FROM users WHERE role = 'master'",
					),
				).n;
				if (masterCount <= 1) {
					res.status(409).json({
						detail:
							"cannot delete the only master account — promote another user first",
					});
					return;
				}
			}
			let paths: Array<string | null> = [];
			db.transaction(() => {
				paths = purgeUserData(state, user.id);
				db.run("DELETE FROM auth_sessions WHERE user_id = $id", {
					$id: user.id,
				});
				db.run("DELETE FROM auth_accounts WHERE user_id = $id", {
					$id: user.id,
				});
				db.run("DELETE FROM auth_two_factor WHERE user_id = $id", {
					$id: user.id,
				});
				db.run("DELETE FROM auth_passkeys WHERE user_id = $id", {
					$id: user.id,
				});
				db.run("DELETE FROM sessions WHERE user_id = $id", { $id: user.id });
				db.run("DELETE FROM permissions WHERE user_id = $id", { $id: user.id });
				db.run("DELETE FROM credentials WHERE user_id = $id", { $id: user.id });
				db.run("DELETE FROM webhooks WHERE owner_id = $id", { $id: user.id });
				db.run(
					"UPDATE cluster_nodes SET created_by_id = NULL WHERE created_by_id = $id",
					{ $id: user.id },
				);
				recordAudit(db, {
					actor: user.username,
					action: "account.deleted",
					target: `user:${user.id}`,
					ip: clientIp(state, req),
				});
				db.run("DELETE FROM users WHERE id = $id", { $id: user.id });
			});
			unlinkQueued(paths);
			res.clearCookie(COOKIE_NAME, { path: "/" });
			res.json({ status: "deleted" });
		}),
	);

	return router;
}

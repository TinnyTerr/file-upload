import { Database, type SQLQueryBindings } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { backfillUids, UID_TABLES } from "../cluster/identity.ts";
import { dbSpan } from "../sentry.ts";
import { ensureColumn } from "./backfill.ts";
import { nowIso, syntheticEmailFor, type UserRow } from "./rows.ts";
import type { Db, Row, SqlParams } from "./types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Strips `--` line comments. Comments are dropped before statement splitting
 * because schema.sql's prose contains semicolons, which would otherwise look
 * like statement terminators. A `--` inside a string literal is left alone. */
function stripSqlComments(schema: string): string {
	return schema
		.split("\n")
		.map((line) => {
			const at = line.indexOf("--");
			if (at === -1) return line;
			// Odd quote count before the marker means we're inside a literal.
			const quotes = (line.slice(0, at).match(/'/g) ?? []).length;
			return quotes % 2 === 1 ? line : line.slice(0, at);
		})
		.join("\n");
}

/** Partitions schema.sql into its CREATE INDEX statements and everything else,
 * so the two halves can straddle the ensureColumn backfills. Splitting on `;`
 * is sound here because schema.sql holds only CREATE TABLE/INDEX statements --
 * no triggers, and no string literal containing a semicolon. */
function splitSchema(schema: string): { tables: string; indexes: string } {
	const tables: string[] = [];
	const indexes: string[] = [];
	for (const raw of stripSqlComments(schema).split(";")) {
		const statement = raw.trim();
		if (!statement) continue;
		const isIndex = /^CREATE\s+(UNIQUE\s+)?INDEX\b/i.test(statement);
		(isIndex ? indexes : tables).push(`${statement};`);
	}
	return { tables: tables.join("\n"), indexes: indexes.join("\n") };
}

/** bun:sqlite adapter -- the default/only Db implementation for now. */
export function createSqliteDb(path: string): Db {
	if (path !== ":memory:") {
		mkdirSync(dirname(path), { recursive: true });
	}
	const sqlite = new Database(path, { create: true });
	sqlite.run("PRAGMA foreign_keys = ON;");
	// A second writer (twelve interval jobs, the cluster pollers, a burst of
	// downloads stamping last_downloaded_at) used to get an immediate
	// SQLITE_BUSY; now it waits up to 5 s for the lock instead.
	sqlite.run("PRAGMA busy_timeout = 5000;");
	if (path !== ":memory:") {
		sqlite.run("PRAGMA journal_mode = WAL;");
		// The standard WAL pairing: durable against process crash, and an OS
		// crash can only lose the last transactions, never corrupt the file.
		// FULL (the default) fsyncs every audit row, session touch and
		// download stamp.
		sqlite.run("PRAGMA synchronous = NORMAL;");
		// 64 MiB page cache (negative = KiB), and let reads go through the
		// page cache via mmap instead of copying through read(2).
		sqlite.run("PRAGMA cache_size = -65536;");
		sqlite.run("PRAGMA mmap_size = 268435456;");
	}
	sqlite.run("PRAGMA temp_store = MEMORY;");

	// Tables first, then the additive column backfills, then indexes. An index
	// declared over a column that only exists via ensureColumn (e.g.
	// ix_directories_is_library) would throw "no such column" on a database a
	// previous version already created, because CREATE TABLE IF NOT EXISTS is a
	// no-op there and the column only lands in the backfill pass below.
	const schema = readFileSync(join(__dirname, "schema.sql"), "utf-8");
	const { tables, indexes } = splitSchema(schema);
	sqlite.run(tables);

	ensureColumn(
		sqlite,
		"users",
		"mfa_required",
		"mfa_required INTEGER NOT NULL DEFAULT 0",
	);
	ensureColumn(
		sqlite,
		"users",
		"webauthn_user_handle",
		"webauthn_user_handle TEXT",
	);
	ensureColumn(sqlite, "users", "display_username", "display_username TEXT");
	ensureColumn(sqlite, "users", "name", "name TEXT NOT NULL DEFAULT ''");
	ensureColumn(sqlite, "users", "email", "email TEXT");
	ensureColumn(
		sqlite,
		"users",
		"email_verified",
		"email_verified INTEGER NOT NULL DEFAULT 0",
	);
	ensureColumn(
		sqlite,
		"users",
		"email_is_synthetic",
		"email_is_synthetic INTEGER NOT NULL DEFAULT 0",
	);
	ensureColumn(sqlite, "users", "image", "image TEXT");
	ensureColumn(
		sqlite,
		"users",
		"two_factor_enabled",
		"two_factor_enabled INTEGER NOT NULL DEFAULT 0",
	);
	ensureColumn(sqlite, "users", "banned", "banned INTEGER NOT NULL DEFAULT 0");
	ensureColumn(sqlite, "users", "ban_reason", "ban_reason TEXT");
	ensureColumn(sqlite, "users", "ban_expires", "ban_expires TEXT");
	ensureColumn(sqlite, "users", "tracking", "tracking INTEGER");
	ensureColumn(
		sqlite,
		"users",
		"updated_at",
		"updated_at TEXT NOT NULL DEFAULT ''",
	);
	ensureColumn(
		sqlite,
		"auth_sessions",
		"impersonated_by",
		"impersonated_by TEXT",
	);
	ensureColumn(
		sqlite,
		"auth_two_factor",
		"totp_last_step",
		"totp_last_step INTEGER",
	);
	ensureColumn(
		sqlite,
		"auth_two_factor",
		"totp_last_code",
		"totp_last_code TEXT",
	);
	// Cloudflare CF-IPCountry, recorded at login. See middleware/auth.ts.
	ensureColumn(sqlite, "sessions", "country_code", "country_code TEXT");
	ensureColumn(sqlite, "credentials", "updated_at", "updated_at TEXT");
	ensureColumn(sqlite, "credentials", "transports", "transports TEXT");
	ensureColumn(
		sqlite,
		"credentials",
		"totp_last_step",
		"totp_last_step INTEGER",
	);
	ensureColumn(
		sqlite,
		"cluster_nodes",
		"role",
		"role TEXT NOT NULL DEFAULT 'follower'",
	);
	ensureColumn(
		sqlite,
		"cluster_nodes",
		"epoch",
		"epoch INTEGER NOT NULL DEFAULT 0",
	);
	ensureColumn(
		sqlite,
		"content_blobs",
		"archived",
		"archived INTEGER NOT NULL DEFAULT 0",
	);
	ensureColumn(
		sqlite,
		"permissions",
		"can_use_torrents",
		"can_use_torrents INTEGER NOT NULL DEFAULT 0",
	);
	ensureColumn(
		sqlite,
		"permissions",
		"can_watch_media",
		"can_watch_media INTEGER NOT NULL DEFAULT 0",
	);
	// Account-hardening flags -- off for every pre-existing account, so nobody
	// gets locked out of a running deployment by an upgrade.
	ensureColumn(
		sqlite,
		"permissions",
		"require_mfa",
		"require_mfa INTEGER NOT NULL DEFAULT 0",
	);
	ensureColumn(
		sqlite,
		"permissions",
		"require_passkey",
		"require_passkey INTEGER NOT NULL DEFAULT 0",
	);
	// Directory nesting + encryption inheritance. Every pre-existing row is its
	// own break point (`encryption_overridden = 1`), which is not merely safe but
	// exactly right: the old model had no inheritance at all, so the resolver
	// degrades to today's behavior for all pre-existing data.
	ensureColumn(
		sqlite,
		"directories",
		"parent_directory_id",
		"parent_directory_id INTEGER REFERENCES directories(id)",
	);
	ensureColumn(
		sqlite,
		"directories",
		"encryption_overridden",
		"encryption_overridden INTEGER NOT NULL DEFAULT 1",
	);
	ensureColumn(
		sqlite,
		"files",
		"encryption_overridden",
		"encryption_overridden INTEGER NOT NULL DEFAULT 1",
	);
	// Password-locked access secrets. Every pre-existing `?ek=` is a random
	// high-entropy token, which is exactly what the 0 default says.
	ensureColumn(
		sqlite,
		"directories",
		"access_is_password",
		"access_is_password INTEGER NOT NULL DEFAULT 0",
	);
	ensureColumn(
		sqlite,
		"files",
		"access_is_password",
		"access_is_password INTEGER NOT NULL DEFAULT 0",
	);
	// Seal & Forget: only set on password-sealed files, so NULL is right for
	// every row that predates it.
	ensureColumn(sqlite, "files", "seal_salt", "seal_salt BLOB");
	// Media library publication -- folders that predate it are unpublished.
	ensureColumn(
		sqlite,
		"directories",
		"is_library",
		"is_library INTEGER NOT NULL DEFAULT 0",
	);
	ensureColumn(
		sqlite,
		"directories",
		"library_visibility",
		"library_visibility TEXT NOT NULL DEFAULT 'restricted'",
	);
	ensureColumn(
		sqlite,
		"directories",
		"library_kind",
		"library_kind TEXT NOT NULL DEFAULT 'series'",
	);
	ensureColumn(
		sqlite,
		"directories",
		"library_overview",
		"library_overview TEXT",
	);
	ensureColumn(
		sqlite,
		"directories",
		"library_poster_file_id",
		"library_poster_file_id INTEGER",
	);
	ensureColumn(
		sqlite,
		"directories",
		"library_published_at",
		"library_published_at TEXT",
	);
	// Gallery presentation of the public folder page. Folders that predate it
	// keep the plain list they have always rendered as.
	ensureColumn(
		sqlite,
		"directories",
		"gallery_view",
		"gallery_view INTEGER NOT NULL DEFAULT 0",
	);
	// Existing torrent jobs predate Real-Debrid, so they are qBittorrent jobs.
	ensureColumn(
		sqlite,
		"torrent_jobs",
		"provider",
		"provider TEXT NOT NULL DEFAULT 'qbittorrent'",
	);
	// Destination folder. Jobs that predate it landed at the root, which is
	// what NULL means. `ON DELETE SET NULL` has to be spelled out here as well
	// as in schema.sql: an ALTER TABLE column carries only the constraints it
	// declares, and without it deleting a folder that a queued torrent points
	// at would throw a foreign-key violation on an upgraded database.
	ensureColumn(
		sqlite,
		"torrent_jobs",
		"target_directory_id",
		"target_directory_id INTEGER REFERENCES directories(id) ON DELETE SET NULL",
	);
	// Persistent dropboxes. Old rows are all one-time links, which these
	// defaults describe exactly.
	for (const ddl of [
		"name TEXT",
		"password_hash TEXT",
		"unlimited INTEGER NOT NULL DEFAULT 0",
		"token_sealed TEXT",
		"upload_count INTEGER NOT NULL DEFAULT 0",
		"bytes_received INTEGER NOT NULL DEFAULT 0",
		"last_used_at TEXT",
	]) {
		ensureColumn(sqlite, "dropbox_upload_links", ddl.split(" ")[0], ddl);
	}
	ensureColumn(sqlite, "torrent_jobs", "debrid_id", "debrid_id TEXT");
	ensureColumn(sqlite, "torrent_jobs", "debrid_status", "debrid_status TEXT");
	ensureColumn(
		sqlite,
		"torrent_jobs",
		"fallback_reason",
		"fallback_reason TEXT",
	);
	// Queueing + seeding. All three are nullable on purpose: an existing job was
	// dispatched the moment it was created, so `started_at` is unknown rather
	// than equal to `created_at`, and the poller falls back to `created_at` for
	// exactly those rows. No job predating this can be in 'seeding'.
	ensureColumn(sqlite, "torrent_jobs", "started_at", "started_at TEXT");
	ensureColumn(sqlite, "torrent_jobs", "seed_ratio", "seed_ratio REAL");
	ensureColumn(sqlite, "torrent_jobs", "seed_seconds", "seed_seconds INTEGER");
	ensureColumn(
		sqlite,
		"webhooks",
		"format",
		"format TEXT NOT NULL DEFAULT 'json'",
	);
	// Anonymous per-browser uploader cookie id on dropbox uploads.
	ensureColumn(sqlite, "dropbox_uploads", "uploader_id", "uploader_id TEXT");
	// Per-key override of the process-wide default rate limit. Existing keys
	// predate the feature and get NULL, meaning "use the default".
	ensureColumn(
		sqlite,
		"api_keys",
		"rate_limit_per_min",
		"rate_limit_per_min INTEGER",
	);
	// Cluster-wide row identity. Nullable because it has to be -- an existing
	// row has no uid until the backfill below mints it, and there is no default
	// expression that could produce a distinct one per row. The UNIQUE indexes
	// live in schema.sql and are created immediately after this block.
	for (const table of UID_TABLES) {
		ensureColumn(sqlite, table, "uid", "uid TEXT");
	}

	sqlite.run(indexes);

	const db: Db = {
		raw: sqlite,
		run(sql: string, params: SqlParams = {}) {
			dbSpan(sql, () => sqlite.query(sql).run(params as SQLQueryBindings));
		},
		get<T = Row>(sql: string, params: SqlParams = {}) {
			// bun:sqlite returns null for a miss, but the Db contract says
			// `T | undefined` -- normalize, or a caller testing `=== undefined`
			// silently never matches a genuine miss.
			const row = dbSpan(
				sql,
				() => sqlite.query(sql).get(params as SQLQueryBindings) as T | null,
			);
			return row ?? undefined;
		},
		all<T = Row>(sql: string, params: SqlParams = {}) {
			return dbSpan(
				sql,
				() => sqlite.query(sql).all(params as SQLQueryBindings) as T[],
			);
		},
		transaction<T>(fn: () => T): T {
			return sqlite.transaction(fn)();
		},
		close() {
			sqlite.close();
		},
	};

	// One-shot, idempotent, live-safe: mints uids for rows that predate the
	// column, in small transactions. Runs here rather than at a call site in
	// index.ts so that every database this process opens is converted, tests
	// included -- a half-converted database is exactly the state the change log
	// must never see.
	backfillUids(db);
	backfillBetterAuthUsers(db);

	return db;
}

/** Ensures a user row has the fields and `auth_accounts` credential record
 * Better Auth expects. Safe to call repeatedly (boot backfill, user creation,
 * password resets, cluster replication, or right before password login). */
export function syncBetterAuthUser(db: Db, userId: number): void {
	const user = db.get<UserRow>("SELECT * FROM users WHERE id = $id", {
		$id: userId,
	});
	if (!user) return;
	const now = nowIso();
	const needsEmail = !user.email;
	const email = user.email || syntheticEmailFor(user.uid ?? user.id);
	const emailIsSynthetic = needsEmail ? 1 : user.email_is_synthetic;
	const name = user.name || user.username;
	const displayUsername = user.display_username ?? user.username;
	const updatedAt = user.updated_at || user.created_at || now;
	const normalizedRole = user.role === "admin" ? "master" : user.role;
	const hasVerifiedTotp = Boolean(
		db.get<{ id: number }>(
			"SELECT id FROM auth_two_factor WHERE user_id = $id AND verified = 1",
			{ $id: user.id },
		),
	);
	const twoFactorEnabled = hasVerifiedTotp ? 1 : user.two_factor_enabled;

	if (
		needsEmail ||
		user.name !== name ||
		user.display_username !== displayUsername ||
		user.updated_at !== updatedAt ||
		user.role !== normalizedRole ||
		user.two_factor_enabled !== twoFactorEnabled
	) {
		db.run(
			`UPDATE users
          SET email = $email,
              email_is_synthetic = $synthetic,
              name = $name,
              display_username = $displayUsername,
              role = $role,
              two_factor_enabled = $twoFactor,
              updated_at = $updatedAt
        WHERE id = $id`,
			{
				$email: email,
				$synthetic: emailIsSynthetic,
				$name: name,
				$displayUsername: displayUsername,
				$role: normalizedRole,
				$twoFactor: twoFactorEnabled,
				$updatedAt: updatedAt,
				$id: user.id,
			},
		);
	}

	if (user.password_hash) {
		const existingCred = db.get<{ id: number; password: string | null }>(
			"SELECT id, password FROM auth_accounts WHERE user_id = $id AND provider_id = 'credential'",
			{ $id: user.id },
		);
		if (!existingCred) {
			db.run(
				`INSERT INTO auth_accounts (account_id, provider_id, user_id, password, created_at, updated_at)
         VALUES ($accountId, 'credential', $userId, $password, $createdAt, $updatedAt)`,
				{
					$accountId: String(user.id),
					$userId: user.id,
					$password: user.password_hash,
					$createdAt: user.created_at || now,
					$updatedAt: now,
				},
			);
		} else if (existingCred.password !== user.password_hash) {
			db.run(
				"UPDATE auth_accounts SET password = $password, updated_at = $now WHERE id = $id",
				{ $password: user.password_hash, $now: now, $id: existingCred.id },
			);
		}
	}
}

/** One-shot idempotent backfill converting pre-existing `users` + WebAuthn
 * `credentials` rows to Better Auth's schema on database open. */
export function backfillBetterAuthUsers(db: Db): void {
	const users = db.all<{ id: number }>(
		`SELECT u.id FROM users u
      WHERE u.email IS NULL OR u.email = '' OR u.name = '' OR u.updated_at = ''
         OR (u.password_hash != '' AND NOT EXISTS (
              SELECT 1 FROM auth_accounts a WHERE a.user_id = u.id AND a.provider_id = 'credential'
            ))`,
	);
	if (users.length > 0) {
		db.transaction(() => {
			for (const u of users) syncBetterAuthUser(db, u.id);
		});
	}

	// Carry forward any pre-existing WebAuthn passkeys into auth_passkeys.
	const legacyPasskeys = db.all<{
		user_id: number;
		webauthn_id: string;
		webauthn_public_key: Uint8Array;
		sign_count: number;
		label: string | null;
		transports: string | null;
		created_at: string;
	}>(
		`SELECT c.user_id, c.webauthn_id, c.webauthn_public_key, c.sign_count, c.label, c.transports, c.created_at
       FROM credentials c
      WHERE c.kind = 'webauthn' AND c.webauthn_id IS NOT NULL AND c.webauthn_public_key IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM auth_passkeys p WHERE p.credential_id = c.webauthn_id
        )`,
	);
	if (legacyPasskeys.length > 0) {
		db.transaction(() => {
			for (const pk of legacyPasskeys) {
				db.run(
					`INSERT INTO auth_passkeys (name, public_key, user_id, credential_id, counter, device_type, backed_up, transports, created_at)
           VALUES ($name, $pubKey, $userId, $credId, $counter, 'singleDevice', 0, $transports, $createdAt)`,
					{
						$name: pk.label ?? "Passkey",
						$pubKey: Buffer.from(pk.webauthn_public_key).toString("base64url"),
						$userId: pk.user_id,
						$credId: pk.webauthn_id,
						$counter: pk.sign_count,
						$transports: pk.transports,
						$createdAt: pk.created_at,
					},
				);
			}
		});
	}
}

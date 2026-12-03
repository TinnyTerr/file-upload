import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "../db/types.ts";
import { getLogger } from "../logging.ts";
import { present } from "../present.ts";

const log = getLogger("app.session");

export const COOKIE_NAME = "fu_session";
export const CSRF_HEADER = "x-csrf-token";
export const SESSION_TTL_SECONDS = 86400 * 7; // 7 days (matches Better Auth default)

export interface SessionRow {
	/** Opaque session token (matches Better Auth's `session.token`). */
	id: string;
	/** Numeric PK in `auth_sessions`. */
	row_id: number;
	user_id: number;
	token: string;
	csrf_token: string;
	created_at: string;
	last_seen_at: string;
	expires_at: string;
	ip_address: string | null;
	user_agent: string | null;
	/** Cloudflare CF-IPCountry at login: ISO 3166-1 alpha-2, or Cloudflare's
	 * `XX` (no data) / `T1` (Tor). NULL when not behind Cloudflare. */
	country_code: string | null;
}

interface RawAuthSessionRow {
	id: number;
	user_id: number;
	token: string;
	csrf_token: string;
	expires_at: string;
	ip_address: string | null;
	user_agent: string | null;
	country_code: string | null;
	last_seen_at: string | null;
	created_at: string;
	updated_at: string;
}

function tokenUrlsafe(bytes: number): string {
	return randomBytes(bytes).toString("base64url");
}

function nowIso(): string {
	return new Date().toISOString();
}

/**
 * Signs a session token using Better Auth's exact HMAC-SHA256 base64 cookie
 * format (`<token>.<base64(hmac_sha256(secretKey, token))>`), so sessions
 * minted by Better Auth and by `SessionManager.create` (e.g. test harness) are
 * completely interchangeable across `auth.api.getSession` and `requireSession`.
 */
export function signSessionCookie(secretKey: string, token: string): string {
	const sig = createHmac("sha256", secretKey).update(token).digest("base64");
	return `${token}.${sig}`;
}

export function unsignSessionCookie(
	secretKey: string,
	cookieValue: string,
): string | null {
	let decoded = cookieValue;
	if (decoded.includes("%")) {
		try {
			decoded = decodeURIComponent(decoded);
		} catch {
			return null;
		}
	}
	const dot = decoded.lastIndexOf(".");
	if (dot === -1) return null;
	const token = decoded.slice(0, dot);
	const sig = decoded.slice(dot + 1);
	const expected = createHmac("sha256", secretKey)
		.update(token)
		.digest("base64");
	const a = Buffer.from(sig);
	const b = Buffer.from(expected);
	if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
	return token;
}

export class SessionManager {
	constructor(
		private readonly secretKey: string,
		private readonly secure: boolean,
	) {}

	create(
		db: Db,
		userId: number,
		opts: {
			ip?: string | null;
			userAgent?: string | null;
			countryCode?: string | null;
		} = {},
	): { cookieValue: string; csrfToken: string; token: string } {
		const token = tokenUrlsafe(24);
		const csrfToken = tokenUrlsafe(32);
		const now = nowIso();
		const expiresAt = new Date(
			Date.now() + SESSION_TTL_SECONDS * 1000,
		).toISOString();
		db.run(
			`INSERT INTO auth_sessions (
         user_id, token, csrf_token, created_at, updated_at, last_seen_at,
         expires_at, ip_address, user_agent, country_code
       ) VALUES (
         $userId, $token, $csrfToken, $now, $now, $now,
         $expiresAt, $ip, $ua, $country
       )`,
			{
				$userId: userId,
				$token: token,
				$csrfToken: csrfToken,
				$now: now,
				$expiresAt: expiresAt,
				$ip: opts.ip ?? null,
				$ua: opts.userAgent ?? null,
				$country: opts.countryCode ?? null,
			},
		);
		return {
			cookieValue: signSessionCookie(this.secretKey, token),
			csrfToken,
			token,
		};
	}

	resolve(db: Db, cookieValue: string | undefined): SessionRow | null {
		if (!cookieValue) return null;
		const token = unsignSessionCookie(this.secretKey, cookieValue);
		if (!token) {
			log.warning("session cookie refused: signature does not verify");
			return null;
		}
		const raw = db.get<RawAuthSessionRow>(
			"SELECT * FROM auth_sessions WHERE token = $token",
			{ $token: token },
		);
		if (!raw) {
			log.info(
				"session cookie refused: validly signed but no such session (revoked or pruned)",
			);
			return null;
		}
		if (new Date(raw.expires_at).getTime() < Date.now()) {
			log.info(
				`session cookie refused: session for user ${raw.user_id} expired at ${raw.expires_at}`,
			);
			return null;
		}

		let csrfToken = raw.csrf_token;
		if (!csrfToken) {
			csrfToken = tokenUrlsafe(32);
			db.run("UPDATE auth_sessions SET csrf_token = $csrf WHERE id = $id", {
				$csrf: csrfToken,
				$id: raw.id,
			});
		}

		let lastSeenAt = raw.last_seen_at || raw.updated_at || raw.created_at;
		const lastSeenMs = new Date(lastSeenAt).getTime();
		if (Date.now() - lastSeenMs > 60_000) {
			const now = nowIso();
			db.run(
				"UPDATE auth_sessions SET last_seen_at = $now, updated_at = $now WHERE id = $id",
				{
					$now: now,
					$id: raw.id,
				},
			);
			lastSeenAt = now;
		}

		return {
			id: raw.token,
			row_id: raw.id,
			user_id: raw.user_id,
			token: raw.token,
			csrf_token: csrfToken,
			created_at: raw.created_at,
			last_seen_at: lastSeenAt,
			expires_at: raw.expires_at,
			ip_address: raw.ip_address,
			user_agent: raw.user_agent,
			country_code: raw.country_code,
		};
	}

	/** Drops expired rows across `auth_sessions`, `auth_verifications`, and legacy
	 * `sessions`. Returns the number of expired session rows removed. */
	pruneExpired(db: Db): number {
		const now = nowIso();
		const activeCount =
			present(
				db.get<{ n: number }>(
					"SELECT COUNT(*) AS n FROM auth_sessions WHERE expires_at < $now",
					{ $now: now },
				),
			).n +
			present(
				db.get<{ n: number }>(
					"SELECT COUNT(*) AS n FROM sessions WHERE expires_at < $now",
					{ $now: now },
				),
			).n;
		db.run("DELETE FROM auth_sessions WHERE expires_at < $now", { $now: now });
		db.run("DELETE FROM auth_verifications WHERE expires_at < $now", {
			$now: now,
		});
		db.run("DELETE FROM sessions WHERE expires_at < $now", { $now: now });
		return activeCount;
	}

	destroy(db: Db, cookieValue: string | undefined): void {
		if (!cookieValue) return;
		const token = unsignSessionCookie(this.secretKey, cookieValue);
		if (!token) return;
		db.run("DELETE FROM auth_sessions WHERE token = $token", { $token: token });
	}

	cookieParams(): {
		httpOnly: true;
		sameSite: "lax";
		secure: boolean;
		maxAge: number;
		path: string;
	} {
		return {
			httpOnly: true,
			sameSite: "lax",
			secure: this.secure,
			maxAge: SESSION_TTL_SECONDS * 1000,
			path: "/",
		};
	}
}

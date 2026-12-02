import {
	createHash,
	createHmac,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";
import type { AppState } from "../appState.ts";
import { getMasterKey } from "../config.ts";
import { openSecret, sealSecret } from "../crypto/secretEncrypt.ts";
import { type InviteCodeRow, nowIso } from "../db/rows.ts";
import type { Db } from "../db/types.ts";
import { HttpError } from "../httpError.ts";
import { present } from "../present.ts";
import {
	allocatedQuotaBytes,
	ensureStorageSettings,
} from "../storage/accounting.ts";

/**
 * Admin-issued invite codes, validated and consumed completely outwith Better Auth.
 *
 * A caller creating an account (either via username/password or via Discord OAuth)
 * must present a valid invite code first. `POST /api/invites/verify` checks the
 * code against `invite_codes` + global storage quota capacity and mints a short-lived
 * HMAC-signed `fu_invite` cookie (`SameSite=lax` so it survives the Discord OAuth
 * redirect round-trip). Both the Express sign-up gate and the OAuth user-creation
 * hook verify and atomically consume the invite row before any user row commits.
 */

export const INVITE_COOKIE_NAME = "fu_invite";
const INVITE_TICKET_TTL_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_USER_QUOTA_BYTES = 107374182400; // 100 GiB (matches schema.sql)

export function hashInviteCode(code: string): string {
	return createHash("sha256").update(code.trim()).digest("hex");
}

export function unsealInviteCode(
	state: AppState,
	row: InviteCodeRow,
): string | null {
	try {
		const raw = Buffer.from(row.code_sealed, "base64url");
		return openSecret(getMasterKey(state.settings), raw).toString("utf8");
	} catch {
		return null;
	}
}

export function createInviteCode(
	state: AppState,
	opts: {
		createdById: number;
		label?: string | null;
		role?: "user" | "master";
		canUpload?: boolean;
		quotaBytes?: number | null;
		maxUses?: number | null;
		expiresAt?: string | null;
	},
): { code: string; row: InviteCodeRow } {
	const role = opts.role === "master" ? "master" : "user";
	const code = `fui_${randomBytes(16).toString("base64url")}`;
	const codeHash = hashInviteCode(code);
	const codeSealed = sealSecret(
		getMasterKey(state.settings),
		Buffer.from(code, "utf8"),
	).toString("base64url");
	const createdAt = nowIso();
	const maxUses =
		opts.maxUses === undefined
			? 1
			: opts.maxUses === null
				? null
				: Math.max(1, Math.floor(opts.maxUses));
	const quotaBytes =
		opts.quotaBytes !== undefined && opts.quotaBytes !== null
			? Math.max(0, Math.floor(opts.quotaBytes))
			: null;

	// Ensure creating an account with this invite wouldn't immediately blow the global cap.
	const settings = ensureStorageSettings(state.db);
	const prospectiveQuota = quotaBytes ?? DEFAULT_USER_QUOTA_BYTES;
	if (
		allocatedQuotaBytes(state.db) + prospectiveQuota >
		settings.global_storage_quota_bytes
	) {
		throw new HttpError(
			400,
			"invite quota would exceed available global storage allocation",
		);
	}

	state.db.run(
		`INSERT INTO invite_codes (
       code_hash, code_sealed, label, role, can_upload, quota_bytes,
       max_uses, use_count, active, expires_at, created_by_id, created_at
     ) VALUES (
       $hash, $sealed, $label, $role, $canUpload, $quotaBytes,
       $maxUses, 0, 1, $expiresAt, $createdBy, $createdAt
     )`,
		{
			$hash: codeHash,
			$sealed: codeSealed,
			$label: opts.label?.trim() || null,
			$role: role,
			$canUpload: opts.canUpload === false ? 0 : 1,
			$quotaBytes: quotaBytes,
			$maxUses: maxUses,
			$expiresAt: opts.expiresAt || null,
			$createdBy: opts.createdById,
			$createdAt: createdAt,
		},
	);
	const row = present(
		state.db.get<InviteCodeRow>(
			"SELECT * FROM invite_codes WHERE code_hash = $hash",
			{ $hash: codeHash },
		),
	);
	return { code, row };
}

function checkInviteUsable(
	state: AppState,
	row: InviteCodeRow | undefined,
): InviteCodeRow {
	if (!row?.active) {
		throw new HttpError(403, "invalid or revoked invite code");
	}
	const now = nowIso();
	if (row.expires_at && row.expires_at <= now) {
		throw new HttpError(403, "invite code has expired");
	}
	if (row.max_uses !== null && row.use_count >= row.max_uses) {
		throw new HttpError(403, "invite code has already been used");
	}
	const settings = ensureStorageSettings(state.db);
	const prospectiveQuota = row.quota_bytes ?? DEFAULT_USER_QUOTA_BYTES;
	if (
		allocatedQuotaBytes(state.db) + prospectiveQuota >
		settings.global_storage_quota_bytes
	) {
		throw new HttpError(
			400,
			"server storage allocation is full; ask an administrator to expand capacity",
		);
	}
	return row;
}

/** Validates a plaintext invite code completely outside Better Auth. */
export function validateInviteCode(
	state: AppState,
	code: string,
): InviteCodeRow {
	const trimmed = code.trim();
	if (!trimmed) {
		throw new HttpError(403, "invite code required");
	}
	const row = state.db.get<InviteCodeRow>(
		"SELECT * FROM invite_codes WHERE code_hash = $hash",
		{ $hash: hashInviteCode(trimmed) },
	);
	return checkInviteUsable(state, row);
}

/** Signs a short-lived HTTP-only invite ticket cookie so OAuth redirects can
 * prove they passed standalone invite validation before leaving for Discord. */
export function signInviteTicket(
	secretKey: string,
	row: InviteCodeRow,
): string {
	const payload = Buffer.from(
		JSON.stringify({
			id: row.id,
			h: row.code_hash,
			exp: Date.now() + INVITE_TICKET_TTL_MS,
		}),
	).toString("base64url");
	const sig = createHmac("sha256", `invite:${secretKey}`)
		.update(payload)
		.digest("base64url");
	return `${payload}.${sig}`;
}

export function inviteCookieParams(secure: boolean) {
	return {
		httpOnly: true as const,
		sameSite: "lax" as const,
		secure,
		maxAge: INVITE_TICKET_TTL_MS,
		path: "/",
	};
}

/** Verifies a signed `fu_invite` cookie and re-checks the live DB row. Returns
 * null (rather than throwing) when absent, expired, tampered, or revoked. */
export function resolveInviteTicket(
	state: AppState,
	cookieValue: string | undefined,
): InviteCodeRow | null {
	if (!cookieValue) return null;
	const dot = cookieValue.lastIndexOf(".");
	if (dot === -1) return null;
	const payload = cookieValue.slice(0, dot);
	const sig = cookieValue.slice(dot + 1);
	const expected = createHmac("sha256", `invite:${state.settings.secretKey}`)
		.update(payload)
		.digest("base64url");
	const a = Buffer.from(sig);
	const b = Buffer.from(expected);
	if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

	try {
		const parsed = JSON.parse(
			Buffer.from(payload, "base64url").toString("utf8"),
		) as { id?: unknown; h?: unknown; exp?: unknown };
		if (
			typeof parsed.id !== "number" ||
			typeof parsed.h !== "string" ||
			typeof parsed.exp !== "number" ||
			parsed.exp <= Date.now()
		) {
			return null;
		}
		const row = state.db.get<InviteCodeRow>(
			"SELECT * FROM invite_codes WHERE id = $id AND code_hash = $h",
			{ $id: parsed.id, $h: parsed.h },
		);
		return checkInviteUsable(state, row);
	} catch {
		return null;
	}
}

/** Atomically consumes one use of an invite code. Returns the updated row, or
 * null if a concurrent request exhausted, revoked, or expired it first. */
export function consumeInviteAtomically(
	db: Db,
	inviteId: number,
): InviteCodeRow | null {
	const now = nowIso();
	const updated = db.get<InviteCodeRow>(
		`UPDATE invite_codes
        SET use_count = use_count + 1,
            last_used_at = $now,
            active = CASE
              WHEN max_uses IS NOT NULL AND use_count + 1 >= max_uses THEN 0
              ELSE active
            END
      WHERE id = $id
        AND active = 1
        AND (expires_at IS NULL OR expires_at > $now)
        AND (max_uses IS NULL OR use_count < max_uses)
      RETURNING *`,
		{ $id: inviteId, $now: now },
	);
	return updated ?? null;
}

import type { NextFunction, Request, Response } from "express";
import type { AppState } from "../appState.ts";
import type { Settings } from "../config.ts";
import { present } from "../present.ts";
import { COOKIE_NAME } from "../security/sessions.ts";
import { deny } from "./deny.ts";

/** The scheme this request actually arrived on, honoring X-Forwarded-Proto
 * only when TRUST_PROXY is on -- mirrors clientIp's proxy trust gate.
 * `req.protocol` alone is never right behind a TLS-terminating proxy: Express
 * has no `app.set("trust proxy", ...)` call in this codebase (clientIp/
 * clientCountry read the headers by hand instead), so it always reports the
 * scheme of the socket the proxy connected on -- http -- regardless of what
 * the browser used. Every absolute URL this server mints (media stream/m3u
 * links, share links, docs base URL, OAuth issuer) must resolve scheme
 * through this, not `req.protocol` directly, or https deployments hand out
 * http links. */
export function requestProtocol(settings: Settings, req: Request): string {
	if (settings.trustProxyMode !== "off") {
		const proto = req.header("x-forwarded-proto");
		if (proto) return present(proto.split(",")[0]).trim();
	}
	return req.protocol;
}

/** Resolves the fu_session cookie into req.sessionRow, mirrors
 * app/deps.py::current_session. 401s if missing/invalid/expired. */
export function requireSession(state: AppState) {
	return (req: Request, res: Response, next: NextFunction): void => {
		const cookieValue = req.cookies?.[COOKIE_NAME] as string | undefined;
		const sessionRow = state.sessionManager.resolve(state.db, cookieValue);
		if (!sessionRow) {
			deny(
				state,
				req,
				res,
				401,
				"not authenticated",
				cookieValue
					? "session cookie present but invalid, expired or revoked"
					: "no session cookie",
			);
			return;
		}
		req.sessionRow = sessionRow;
		res.setHeader("X-CSRF-Token", sessionRow.csrf_token);
		next();
	};
}

/** Real client IP behind a trusted proxy. TRUST_PROXY=cloudflare prefers
 * CF-Connecting-IP; TRUST_PROXY=true uses leftmost X-Forwarded-For but still
 * honors CF-Connecting-IP when Cloudflare headers are present, since
 * Cloudflare sets it authoritatively while XFF is client-appendable. */
export function clientIp(state: AppState, req: Request): string {
	const mode = state.settings.trustProxyMode;
	if (mode !== "off") {
		const cfIp = req.header("cf-connecting-ip");
		if (cfIp && (mode === "cloudflare" || req.header("cf-ray")))
			return cfIp.trim();
		if (mode !== "cloudflare") {
			const forwarded = req.header("x-forwarded-for");
			if (forwarded) return present(forwarded.split(",")[0]).trim();
		}
	}
	return req.socket.remoteAddress || "";
}

/** Cloudflare's own marker for "no country data for this client". */
export const COUNTRY_UNKNOWN = "XX";
/** Cloudflare's own marker for a client arriving over the Tor network. It is
 * not an ISO country, so it must never be rendered as a flag or looked up in a
 * country table -- it means "exit node, origin unknowable". */
export const COUNTRY_TOR = "T1";

/**
 * The visitor's region, from Cloudflare's `CF-IPCountry` header.
 *
 * Two-character ISO 3166-1 alpha-2, plus Cloudflare's two specials: `XX` for a
 * client it has no country data for, and `T1` for one coming out of Tor.
 *
 * Only trusted on the same terms as `clientIp`: `TRUST_PROXY=cloudflare`, or
 * `TRUST_PROXY=true` with a `CF-Ray` present to show the request really did
 * pass through Cloudflare. Any client can *send* this header, so reading it
 * without that gate would let a visitor pick their own country. Returns null
 * when there is nothing trustworthy to report -- the column stays NULL rather
 * than being filled with a guess.
 */
export function clientCountry(state: AppState, req: Request): string | null {
	const mode = state.settings.trustProxyMode;
	if (mode === "off") return null;
	if (mode !== "cloudflare" && !req.header("cf-ray")) return null;
	const raw = (req.header("cf-ipcountry") ?? "").trim().toUpperCase();
	// A letter followed by a letter or digit: covers every ISO alpha-2 code and
	// both of Cloudflare's specials (XX is letters, T1 is not). Anything else is
	// a malformed header and is treated as absent.
	if (!/^[A-Z][A-Z0-9]$/.test(raw)) return null;
	return raw;
}

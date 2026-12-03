/**
 * Unified Bun production build script.
 * Replaces Vite for bundling the React frontend, precompressing assets,
 * and uploading Sentry sourcemaps when credentials are present.
 *
 * Usage: bun run build.ts
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const ENTRYPOINT = "src/client/index.html";
const OUT_DIR = "public";

function loadRootEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	if (!existsSync(".env")) return env;
	for (const line of readFileSync(".env", "utf-8").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq === -1) continue;
		const key = trimmed.slice(0, eq).trim();
		const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
		env[key] = val;
	}
	return env;
}

const rootEnv = loadRootEnv();
const env = (key: string): string | undefined =>
	process.env[key] ?? rootEnv[key] ?? undefined;

function sentryRelease(): string {
	const pkg = JSON.parse(readFileSync("package.json", "utf-8")) as {
		version: string;
	};
	let sha = process.env.BUILD_SHA?.trim().slice(0, 12) ?? "";
	if (!sha) {
		try {
			sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
				stdio: ["ignore", "pipe", "ignore"],
			})
				.toString()
				.trim();
		} catch {
			/* no checkout: release is the bare version */
		}
	}
	return `fileupload@${sha ? `${pkg.version}+${sha}` : pkg.version}`;
}

const release = sentryRelease();
const rate = (key: string, fallback: number): number => {
	const n = Number(env(key));
	return env(key) !== undefined && Number.isFinite(n) ? n : fallback;
};

const uploadSourcemaps = Boolean(
	env("SENTRY_AUTH_TOKEN") && env("SENTRY_ORG") && env("SENTRY_PROJECT_WEB"),
);

async function buildFrontend() {
	console.log(`\n\x1b[36m▸ Bun.build (${ENTRYPOINT} → ${OUT_DIR})\x1b[0m`);
	const result = await Bun.build({
		entrypoints: [ENTRYPOINT],
		outdir: OUT_DIR,
		minify: true,
		splitting: true,
		sourcemap: uploadSourcemaps ? "external" : "none",
		naming: {
			entry: "assets/[name]-[hash].[ext]",
			chunk: "assets/[name]-[hash].[ext]",
			asset: "assets/[name]-[hash].[ext]",
		},
		define: {
			__SENTRY_DSN__: JSON.stringify(env("SENTRY_DSN_WEB") ?? ""),
			__SENTRY_RELEASE__: JSON.stringify(release),
			__PORTFOLIO_URL__: JSON.stringify(env("PORTFOLIO_URL") ?? ""),
			__SENTRY_TRACES_RATE__: String(rate("SENTRY_TRACES_SAMPLE_RATE", 0.1)),
			__SENTRY_REPLAY_RATE__: String(rate("SENTRY_REPLAY_SAMPLE_RATE", 0.05)),
		},
	});

	if (!result.success) {
		for (const log of result.logs) console.error(log);
		process.exit(1);
	}
}

function uploadSentrySourcemaps() {
	if (!uploadSourcemaps) return;
	console.log(`\n\x1b[36m▸ Uploading Sentry sourcemaps (${release})\x1b[0m`);

	const sentryEnv = {
		...process.env,
		SENTRY_AUTH_TOKEN: env("SENTRY_AUTH_TOKEN"),
		SENTRY_ORG: env("SENTRY_ORG"),
		SENTRY_PROJECT: env("SENTRY_PROJECT_WEB"),
		...(env("SENTRY_URL") ? { SENTRY_URL: env("SENTRY_URL") } : {}),
	};

	const runCli = (args: string[]) => {
		const res = spawnSync("bunx", ["@sentry/cli", ...args], {
			stdio: "inherit",
			env: sentryEnv,
		});
		if (res.status !== 0) {
			console.error(`\x1b[31m✗ sentry-cli failed: ${args.join(" ")}\x1b[0m`);
			process.exit(res.status ?? 1);
		}
	};

	runCli(["releases", "new", release]);
	runCli(["releases", "set-commits", release, "--auto", "--ignore-missing"]);
	runCli(["sourcemaps", "upload", "--release", release, OUT_DIR]);
	runCli(["releases", "finalize", release]);
}

function deleteSourcemaps(dir: string) {
	if (!existsSync(dir)) return;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			deleteSourcemaps(full);
		} else if (entry.name.endsWith(".map")) {
			rmSync(full);
		}
	}
}

function precompress() {
	const assetsDir = join(OUT_DIR, "assets");
	if (!existsSync(assetsDir)) return;

	console.log(`\n\x1b[36m▸ Precompressing ${assetsDir}\x1b[0m`);
	for (const f of readdirSync(assetsDir)) {
		if (!/\.(js|css|svg|json|wasm)$/.test(f)) continue;
		const filePath = join(assetsDir, f);
		const buf = readFileSync(filePath);
		if (buf.length < 1024) continue;

		const br = brotliCompressSync(buf, {
			params: {
				[constants.BROTLI_PARAM_QUALITY]: 11,
				[constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
			},
		});
		if (br.length < buf.length) writeFileSync(`${filePath}.br`, br);

		const gz = gzipSync(buf, { level: 9 });
		if (gz.length < buf.length) writeFileSync(`${filePath}.gz`, gz);
	}
}

await buildFrontend();
uploadSentrySourcemaps();
deleteSourcemaps(OUT_DIR);
precompress();

console.log(`\n\x1b[32m✓ Build complete → ${OUT_DIR}\x1b[0m`);

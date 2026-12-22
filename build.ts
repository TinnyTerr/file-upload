/**
 * Unified Bun production build script.
 * Replaces Vite for bundling the React frontend, precompressing assets,
 * and uploading Sentry sourcemaps when credentials are present.
 *
 * Usage: bun run build.ts
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import tailwind from "bun-plugin-tailwind";

const REPO_ROOT = dirname(fileURLToPath(import.meta.url));
export const ENTRYPOINT = join(REPO_ROOT, "public/index.html");
export const OUT_DIR = process.env.OUT_DIR
	? resolve(process.env.OUT_DIR)
	: join(REPO_ROOT, "dist");

const env = (key: string): string | undefined => process.env[key] || undefined;

function sentryRelease(): string {
	const pkg = JSON.parse(
		readFileSync(join(REPO_ROOT, "package.json"), "utf-8"),
	) as {
		version: string;
	};
	let sha = process.env.BUILD_SHA?.trim().slice(0, 12) ?? "";
	if (!sha) {
		try {
			sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
				cwd: REPO_ROOT,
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

export interface BuildFrontendOptions {
	/** Dev mode disables minification and enables inline sourcemaps for fast rebuilds + readable stack traces. */
	dev?: boolean;
	/** Suppress the banner log line on watch rebuilds. */
	quiet?: boolean;
}

export async function buildFrontend(
	opts: BuildFrontendOptions = {},
): Promise<void> {
	const dev = Boolean(opts.dev);
	if (!opts.quiet) {
		console.log(
			`\n\x1b[36m▸ Bun.build (${ENTRYPOINT} → ${OUT_DIR}${dev ? ", dev" : ""})\x1b[0m`,
		);
	}
	const result = await Bun.build({
		entrypoints: [ENTRYPOINT],
		outdir: OUT_DIR,
		publicPath: "/",
		minify: !dev,
		splitting: true,
		plugins: [
			tailwind,
			{
				name: "bun-markdown",
				setup(build) {
					build.onLoad({ filter: /\.md$/ }, async (args) => {
						const md = await Bun.file(args.path).text();
						const html = Bun.markdown.html(md, { headings: { ids: true } });
						return {
							contents: `export default ${JSON.stringify(html)};`,
							loader: "js",
						};
					});
				},
			},
		],
		sourcemap: dev ? "linked" : uploadSourcemaps ? "external" : "none",
		naming: {
			entry: "[name].[ext]",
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
		const messages = result.logs.map((l) => String(l));
		for (const log of result.logs) console.error(log);
		if (dev) {
			throw new Error(messages.join("\n") || "Bun.build failed");
		}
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

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatCompressed(compressed: number, raw: number): string {
	const pct = (((raw - compressed) / raw) * 100).toFixed(1);
	return `${formatBytes(compressed)} (-${pct}%)`;
}

function precompress() {
	const assetsDir = join(OUT_DIR, "assets");
	if (!existsSync(assetsDir)) return;

	console.log(`\n\x1b[36m▸ Precompressing ${assetsDir}\x1b[0m`);
	const rows: Array<{
		File: string;
		Raw: string;
		Brotli: string;
		Gzip: string;
	}> = [];
	let totalRaw = 0;
	let totalBr = 0;
	let totalGz = 0;

	for (const f of readdirSync(assetsDir).sort()) {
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
		const brSize = Math.min(br.length, buf.length);
		if (br.length < buf.length) writeFileSync(`${filePath}.br`, br);

		const gz = gzipSync(buf, { level: 9 });
		const gzSize = Math.min(gz.length, buf.length);
		if (gz.length < buf.length) writeFileSync(`${filePath}.gz`, gz);

		totalRaw += buf.length;
		totalBr += brSize;
		totalGz += gzSize;
		rows.push({
			File: f,
			Raw: formatBytes(buf.length),
			Brotli: formatCompressed(brSize, buf.length),
			Gzip: formatCompressed(gzSize, buf.length),
		});
	}

	if (rows.length > 0) {
		rows.push({
			File: "Total",
			Raw: formatBytes(totalRaw),
			Brotli: formatCompressed(totalBr, totalRaw),
			Gzip: formatCompressed(totalGz, totalRaw),
		});
		console.table(rows);
	}
}

if (import.meta.main) {
	await buildFrontend();
	const swSrc = join(REPO_ROOT, "public/sw.js");
	if (existsSync(swSrc)) {
		copyFileSync(swSrc, join(OUT_DIR, "sw.js"));
	}
	uploadSentrySourcemaps();
	deleteSourcemaps(OUT_DIR);
	precompress();

	console.log(`\n\x1b[32m✓ Build complete → ${OUT_DIR}\x1b[0m`);
}

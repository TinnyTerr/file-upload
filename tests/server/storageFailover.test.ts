import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getMasterKey } from "../../server/src/config.ts";
import { encryptFile } from "../../server/src/crypto/aead.ts";
import { seal } from "../../server/src/crypto/secretbox.ts";
import { nowIso, type UserRow } from "../../server/src/db/rows.ts";
import { present } from "../../server/src/present.ts";
import { StorageAvailability } from "../../server/src/storage/availability.ts";
import { compressFile } from "../../server/src/storage/compress.ts";
import { type ClusterHarness, makeCluster } from "./clusterHarness.ts";
import { makeDirectory, makeUser } from "./harness.ts";

let liveStorageDir: string;
let prevStorageDir: string | undefined;

beforeAll(() => {
	prevStorageDir = process.env.FILEUPLOAD_STORAGE;
	liveStorageDir = mkdtempSync(join(tmpdir(), "fu-failover-"));
	process.env.FILEUPLOAD_STORAGE = liveStorageDir;
});

afterEach(() => {
	process.env.FILEUPLOAD_STORAGE = liveStorageDir;
});

afterAll(() => {
	if (prevStorageDir === undefined) delete process.env.FILEUPLOAD_STORAGE;
	else process.env.FILEUPLOAD_STORAGE = prevStorageDir;
	rmSync(liveStorageDir, { recursive: true, force: true });
});

function writeBlobOnDisk(bytes: Buffer): {
	relPath: string;
	sha256: string;
	md5: string;
} {
	const relPath = `ab/cd/${randomBytes(8).toString("hex")}`;
	const fullPath = join(liveStorageDir, relPath);
	mkdirSync(dirname(fullPath), { recursive: true });
	writeFileSync(fullPath, bytes);
	return {
		relPath,
		sha256: createHash("sha256").update(bytes).digest("hex"),
		md5: createHash("md5").update(bytes).digest("hex"),
	};
}

function insertBlobAndFile(
	clusterNode: ClusterHarness["master"],
	owner: UserRow,
	opts: {
		relPath: string;
		filename: string;
		contentType: string;
		sizeBytes: number;
		storedSizeBytes: number;
		sha256: string;
		md5: string;
		storedSha256?: string;
		transformKey?: string;
		encryptionMode?: "none" | "server";
		encKeyBlob?: Buffer | null;
		compressed?: number;
		directoryId?: number | null;
	},
): { fileId: number; slug: string } {
	clusterNode.db.run(
		`INSERT INTO content_blobs (
       storage_path, content_type, size_bytes, stored_size_bytes,
       sha256, md5, stored_sha256, transform_key, ref_count, created_at
     ) VALUES ($path, $ct, $size, $stored, $sha, $md5, $storedSha, $tk, 1, $now)`,
		{
			$path: opts.relPath,
			$ct: opts.contentType,
			$size: opts.sizeBytes,
			$stored: opts.storedSizeBytes,
			$sha: opts.sha256,
			$md5: opts.md5,
			$storedSha: opts.storedSha256 ?? opts.sha256,
			$tk: opts.transformKey ?? "plain",
			$now: nowIso(),
		},
	);
	const blobId = present(
		clusterNode.db.get<{ id: number }>("SELECT last_insert_rowid() AS id"),
	).id;

	clusterNode.db.run(
		`INSERT INTO files (
       owner_id, directory_id, blob_id, storage_path, original_filename, source_type,
       size_bytes, stored_size_bytes, content_type, encryption_mode,
       enc_key_blob, encryption_overridden, compressed, created_at
     ) VALUES ($owner, $dir, $blobId, $path, $name, 'upload', $size, $stored, $ct, $encMode, $keyBlob, 1, $cmp, $now)`,
		{
			$owner: owner.id,
			$dir: opts.directoryId ?? null,
			$blobId: blobId,
			$path: opts.relPath,
			$name: opts.filename,
			$size: opts.sizeBytes,
			$stored: opts.storedSizeBytes,
			$ct: opts.contentType,
			$encMode: opts.encryptionMode ?? "none",
			$keyBlob: opts.encKeyBlob ?? null,
			$cmp: opts.compressed ?? 0,
			$now: nowIso(),
		},
	);
	const fileId = present(
		clusterNode.db.get<{ id: number }>("SELECT last_insert_rowid() AS id"),
	).id;
	const slug = randomBytes(8).toString("base64url");
	clusterNode.db.run(
		`INSERT INTO links (file_id, slug, max_uses, use_count, active, created_at)
     VALUES ($file, $slug, NULL, 0, 1, $now)`,
		{ $file: fileId, $slug: slug, $now: nowIso() },
	);
	return { fileId, slug };
}

function makeIoFailingAvailability(code = "EIO"): StorageAvailability {
	return new StorageAvailability({
		storageRoot: () => liveStorageDir,
		stat: async () => {
			const err = Object.assign(new Error(`${code}: input/output error`), {
				code,
			});
			throw err;
		},
		probeTimeoutMs: 100,
		cooldownMs: 60_000,
		recoveryIntervalMs: 0,
	});
}

describe("StorageAvailability", () => {
	test("hung stat times out cleanly without hanging or unhandled rejections", async () => {
		const avail = new StorageAvailability({
			storageRoot: () => liveStorageDir,
			stat: () => new Promise(() => {}),
			probeTimeoutMs: 40,
			cooldownMs: 5_000,
			recoveryIntervalMs: 0,
		});
		try {
			const started = performance.now();
			const res = await avail.probe({ force: true });
			expect(performance.now() - started).toBeLessThan(1000);
			expect(res.status).toBe("error");
			expect(res.detail).toBe("storage probe timed out");
			expect(avail.isKnownUnavailable()).toBe(true);
		} finally {
			avail.dispose();
		}
	});

	test("coalesces concurrent probes onto one in-flight check", async () => {
		let calls = 0;
		const avail = new StorageAvailability({
			storageRoot: () => liveStorageDir,
			stat: async (p) => {
				calls += 1;
				await new Promise((r) => setTimeout(r, 20));
				return statSync(p);
			},
			access: async () => {},
			statfs: async () => ({
				blocks: 1_000_000n,
				bsize: 4096n,
				bavail: 500_000n,
			}),
			recoveryIntervalMs: 0,
		});
		try {
			const results = await Promise.all([
				avail.probe({ force: true }),
				avail.probe({ force: true }),
				avail.probe({ force: true }),
				avail.probe({ force: true }),
				avail.probe({ force: true }),
			]);
			expect(calls).toBe(1);
			for (const r of results) expect(r.status).toBe("ok");
		} finally {
			avail.dispose();
		}
	});

	test("recovers to available once storage responds again after cooldown", async () => {
		let fail = true;
		const avail = new StorageAvailability({
			storageRoot: () => liveStorageDir,
			stat: async (p) => {
				if (fail) {
					throw Object.assign(new Error("EIO: disk offline"), { code: "EIO" });
				}
				return statSync(p);
			},
			access: async () => {},
			statfs: async () => ({
				blocks: 1_000_000n,
				bsize: 4096n,
				bavail: 500_000n,
			}),
			cooldownMs: 25,
			recoveryIntervalMs: 0,
		});
		try {
			const down = await avail.probe({ force: true });
			expect(down.status).toBe("error");
			expect(avail.isKnownUnavailable()).toBe(true);

			fail = false;
			await new Promise((r) => setTimeout(r, 35));
			await avail.ensureAvailableForWrite();
			expect(avail.isKnownUnavailable()).toBe(false);
		} finally {
			avail.dispose();
		}
	});
});

describe("Cluster in-memory peer failover and write fail-fast", () => {
	test("serves plain and ranged downloads through memory from peer when local storage fails I/O", async () => {
		const cluster = await makeCluster({ size: 2 });
		try {
			cluster.linkAll();
			const [nodeA, nodeB] = cluster.nodes;
			const userA = await makeUser(nodeA.db, "alice");
			const userB = await makeUser(nodeB.db, "alice");

			const body = Buffer.from(
				"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
			);
			const diskBlob = writeBlobOnDisk(body);
			insertBlobAndFile(nodeB, userB, {
				relPath: diskBlob.relPath,
				filename: "sample.bin",
				contentType: "application/octet-stream",
				sizeBytes: body.length,
				storedSizeBytes: body.length,
				sha256: diskBlob.sha256,
				md5: diskBlob.md5,
			});
			const { slug } = insertBlobAndFile(nodeA, userA, {
				relPath: `ab/cd/${randomBytes(8).toString("hex")}`,
				filename: "sample.bin",
				contentType: "application/octet-stream",
				sizeBytes: body.length,
				storedSizeBytes: body.length,
				sha256: diskBlob.sha256,
				md5: diskBlob.md5,
			});

			nodeA.state.storageAvailability.dispose();
			nodeA.state.storageAvailability = makeIoFailingAvailability("EIO");

			const fullRes = await nodeA.request(`/api/file/${slug}/raw`);
			expect(fullRes.status).toBe(200);
			expect(Buffer.from(await fullRes.arrayBuffer())).toEqual(body);

			const rangeRes = await nodeA.request(`/api/file/${slug}/raw`, {
				headers: { Range: "bytes=10-29" },
			});
			expect(rangeRes.status).toBe(206);
			expect(rangeRes.headers.get("content-range")).toBe(
				`bytes 10-29/${body.length}`,
			);
			expect(Buffer.from(await rangeRes.arrayBuffer())).toEqual(
				body.subarray(10, 30),
			);
		} finally {
			cluster.close();
		}
	});

	test("streams encrypted+compressed file from peer through memory and decrypts on the fly", async () => {
		const cluster = await makeCluster({ size: 2 });
		try {
			cluster.linkAll();
			const [nodeA, nodeB] = cluster.nodes;
			const userA = await makeUser(nodeA.db, "bob");
			const userB = await makeUser(nodeB.db, "bob");

			const plain = Buffer.from(
				"hello from encrypted peer memory! ".repeat(500),
			);
			const tmpPlain = join(liveStorageDir, "plain.tmp");
			const tmpZstd = join(liveStorageDir, "zstd.tmp");
			const relEnc = `ab/cd/${randomBytes(8).toString("hex")}`;
			const fullEnc = join(liveStorageDir, relEnc);
			mkdirSync(dirname(fullEnc), { recursive: true });
			writeFileSync(tmpPlain, plain);
			await compressFile(tmpPlain, tmpZstd);
			const perFileKey = randomBytes(32);
			await encryptFile(perFileKey, tmpZstd, fullEnc);
			const encBytes = await Bun.file(fullEnc).bytes();
			rmSync(tmpPlain, { force: true });
			rmSync(tmpZstd, { force: true });

			const plainSha = createHash("sha256").update(plain).digest("hex");
			const plainMd5 = createHash("md5").update(plain).digest("hex");
			const storedSha = createHash("sha256").update(encBytes).digest("hex");
			const tk = `server:zstd:v1`;
			const encKeyBlobA = seal(getMasterKey(nodeA.state.settings), perFileKey);
			const encKeyBlobB = seal(getMasterKey(nodeB.state.settings), perFileKey);

			insertBlobAndFile(nodeB, userB, {
				relPath: relEnc,
				filename: "secret.txt",
				contentType: "text/plain",
				sizeBytes: plain.length,
				storedSizeBytes: encBytes.length,
				sha256: plainSha,
				md5: plainMd5,
				storedSha256: storedSha,
				transformKey: tk,
				encryptionMode: "server",
				encKeyBlob: encKeyBlobB,
				compressed: 1,
			});
			const { fileId, slug } = insertBlobAndFile(nodeA, userA, {
				relPath: `ab/cd/${randomBytes(8).toString("hex")}`,
				filename: "secret.txt",
				contentType: "text/plain",
				sizeBytes: plain.length,
				storedSizeBytes: encBytes.length,
				sha256: plainSha,
				md5: plainMd5,
				storedSha256: storedSha,
				transformKey: tk,
				encryptionMode: "server",
				encKeyBlob: encKeyBlobA,
				compressed: 1,
			});

			nodeA.state.storageAvailability.dispose();
			nodeA.state.storageAvailability = makeIoFailingAvailability("ESTALE");

			const res = await nodeA.request(`/api/file/${slug}/raw`);
			expect(res.status).toBe(200);
			expect(Buffer.from(await res.arrayBuffer())).toEqual(plain);

			const auth = nodeA.signIn(userA);
			const ownerRes = await nodeA.request(`/api/files/${fileId}/content`, {
				cookie: auth.cookie,
			});
			expect(ownerRes.status).toBe(200);
			expect(Buffer.from(await ownerRes.arrayBuffer())).toEqual(plain);
		} finally {
			cluster.close();
		}
	});

	test("streams media library video through memory from peer when local storage is down", async () => {
		const cluster = await makeCluster({ size: 2 });
		try {
			cluster.linkAll();
			const [nodeA, nodeB] = cluster.nodes;
			const userA = await makeUser(nodeA.db, "viewer");
			const userB = await makeUser(nodeB.db, "viewer");

			const dirA = makeDirectory(nodeA.db, {
				ownerId: userA.id,
				title: "Movies",
			});
			nodeA.db.run(
				"UPDATE directories SET is_library = 1, library_visibility = 'public' WHERE id = $id",
				{ $id: dirA },
			);

			const videoBytes = randomBytes(4096);
			const diskBlob = writeBlobOnDisk(videoBytes);
			insertBlobAndFile(nodeB, userB, {
				relPath: diskBlob.relPath,
				filename: "clip.mp4",
				contentType: "video/mp4",
				sizeBytes: videoBytes.length,
				storedSizeBytes: videoBytes.length,
				sha256: diskBlob.sha256,
				md5: diskBlob.md5,
			});
			const { fileId } = insertBlobAndFile(nodeA, userA, {
				relPath: `ab/cd/${randomBytes(8).toString("hex")}`,
				filename: "clip.mp4",
				contentType: "video/mp4",
				sizeBytes: videoBytes.length,
				storedSizeBytes: videoBytes.length,
				sha256: diskBlob.sha256,
				md5: diskBlob.md5,
				directoryId: dirA,
			});

			nodeA.state.storageAvailability.dispose();
			nodeA.state.storageAvailability = makeIoFailingAvailability("EIO");

			const res = await nodeA.request(`/api/media/stream/${fileId}`, {
				headers: { Range: "bytes=100-199" },
			});
			expect(res.status).toBe(206);
			expect(res.headers.get("content-range")).toBe(
				`bytes 100-199/${videoBytes.length}`,
			);
			expect(Buffer.from(await res.arrayBuffer())).toEqual(
				videoBytes.subarray(100, 200),
			);
		} finally {
			cluster.close();
		}
	});

	test("gives up with 503 storage unavailable when local storage is down and no peer has the blob", async () => {
		const cluster = await makeCluster({ size: 2 });
		try {
			cluster.linkAll();
			const [nodeA] = cluster.nodes;
			const userA = await makeUser(nodeA.db, "orphan");
			const bytes = Buffer.from("missing everywhere");
			const { slug } = insertBlobAndFile(nodeA, userA, {
				relPath: `ab/cd/${randomBytes(8).toString("hex")}`,
				filename: "missing.txt",
				contentType: "text/plain",
				sizeBytes: bytes.length,
				storedSizeBytes: bytes.length,
				sha256: createHash("sha256").update(bytes).digest("hex"),
				md5: createHash("md5").update(bytes).digest("hex"),
			});

			nodeA.state.storageAvailability.dispose();
			nodeA.state.storageAvailability = makeIoFailingAvailability("EIO");

			const res = await nodeA.request(`/api/file/${slug}/raw`);
			expect(res.status).toBe(503);
			expect(await res.json()).toEqual({ detail: "storage unavailable" });
		} finally {
			cluster.close();
		}
	});

	test("fails fast with 503 on uploads while storage is unavailable", async () => {
		const cluster = await makeCluster({ size: 1 });
		try {
			const [node] = cluster.nodes;
			const user = await makeUser(node.db, "uploader");
			const auth = node.signIn(user);

			node.state.storageAvailability.dispose();
			node.state.storageAvailability = makeIoFailingAvailability("EIO");
			await node.state.storageAvailability.probe({ force: true });
			expect(node.state.storageAvailability.isKnownUnavailable()).toBe(true);

			const initRes = await node.request("/api/files/upload/init", {
				method: "POST",
				cookie: auth.cookie,
				csrf: auth.csrf,
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					original_filename: "a.txt",
					total_size: 10,
				}),
			});
			expect(initRes.status).toBe(503);
			expect(await initRes.json()).toEqual({ detail: "storage unavailable" });

			const chunkRes = await node.request("/api/files/upload/chunk?index=0", {
				method: "POST",
				cookie: auth.cookie,
				csrf: auth.csrf,
				body: "abc",
			});
			expect(chunkRes.status).toBe(503);
			expect(await chunkRes.json()).toEqual({ detail: "storage unavailable" });

			const form = new FormData();
			form.append("original_filename", "a.txt");
			form.append("file", new Blob(["hello"]));
			const uploadRes = await node.request("/api/files/upload", {
				method: "POST",
				cookie: auth.cookie,
				csrf: auth.csrf,
				body: form,
			});
			expect(uploadRes.status).toBe(503);
			expect(await uploadRes.json()).toEqual({ detail: "storage unavailable" });
		} finally {
			cluster.close();
		}
	});

	test("cluster blob endpoint supports Range and returns 503 when its own storage is down", async () => {
		const cluster = await makeCluster({ size: 2 });
		try {
			const [nodeA, nodeB] = cluster.nodes;
			const userB = await makeUser(nodeB.db, "peer");
			const body = Buffer.from("abcdefghijklmnopqrstuvwxyz");
			const diskBlob = writeBlobOnDisk(body);
			insertBlobAndFile(nodeB, userB, {
				relPath: diskBlob.relPath,
				filename: "alpha.txt",
				contentType: "text/plain",
				sizeBytes: body.length,
				storedSizeBytes: body.length,
				sha256: diskBlob.sha256,
				md5: diskBlob.md5,
			});

			const okRange = await nodeB.asPeer(
				`/api/cluster/blobs/${diskBlob.sha256}?transform=plain`,
				{ headers: { Range: "bytes=2-5" } },
			);
			expect(okRange.status).toBe(206);
			expect(await okRange.text()).toBe("cdef");

			const badRange = await nodeB.asPeer(
				`/api/cluster/blobs/${diskBlob.sha256}?transform=plain`,
				{ headers: { Range: "bytes=999-1000" } },
			);
			expect(badRange.status).toBe(416);

			nodeB.state.storageAvailability.dispose();
			nodeB.state.storageAvailability = makeIoFailingAvailability("EIO");
			await nodeB.state.storageAvailability.probe({ force: true });

			const downGet = await nodeB.asPeer(
				`/api/cluster/blobs/${diskBlob.sha256}?transform=plain`,
			);
			expect(downGet.status).toBe(503);

			const downHead = await nodeB.asPeer(
				`/api/cluster/blobs/${diskBlob.sha256}?transform=plain`,
				{ method: "HEAD" },
			);
			expect(downHead.status).toBe(503);
			void nodeA;
		} finally {
			cluster.close();
		}
	});
});

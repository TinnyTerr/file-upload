import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as logic from "../../public/src/logic";

const LOGIC_DIR = resolve(import.meta.dir, "../../public/src/logic");

describe("logic/ contract", () => {
	test("exposes all domain namespaces and API helpers", () => {
		expect(typeof logic.api.get).toBe("function");
		expect(typeof logic.api.post).toBe("function");
		expect(typeof logic.auth.login).toBe("function");
		expect(typeof logic.auth.logout).toBe("function");
		expect(typeof logic.account.getMe).toBe("function");
		expect(typeof logic.drive.getDriveChildren).toBe("function");
		expect(typeof logic.files.listFiles).toBe("function");
		expect(typeof logic.directories.createDirectory).toBe("function");
		expect(typeof logic.download.getPublicFileInfo).toBe("function");
		expect(typeof logic.dropbox.listDropboxes).toBe("function");
		expect(typeof logic.media.getMediaLibrary).toBe("function");
		expect(typeof logic.torrents.listTorrents).toBe("function");
		expect(typeof logic.watch.listWatchRooms).toBe("function");
		expect(typeof logic.keys.listApiKeys).toBe("function");
		expect(typeof logic.oauth.listOAuthApps).toBe("function");
		expect(typeof logic.cluster.getClusterSelf).toBe("function");
		expect(typeof logic.admin.listUsers).toBe("function");
		expect(typeof logic.crypto.encryptBytes).toBe("function");
	});

	test("logic/ has zero React, Tailwind, or UI component imports", () => {
		for (const file of readdirSync(LOGIC_DIR)) {
			if (!file.endsWith(".ts")) continue;
			const src = readFileSync(join(LOGIC_DIR, file), "utf8");
			expect(src).not.toMatch(/from ["']react/);
			expect(src).not.toMatch(/from ["']lucide-react/);
			expect(src).not.toMatch(/components\//);
		}
	});
});

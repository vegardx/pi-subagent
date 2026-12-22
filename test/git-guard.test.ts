import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { RealFSProvider } from "@earendil-works/gondolin";
import { describe, expect, it } from "vitest";
import {
	namesGitMetadata,
	withGitMetadataGuard,
} from "../src/sandbox/git-guard.js";

async function workspace() {
	const root = path.join(tmpdir(), `pi-subagent-git-guard-${randomUUID()}`);
	await mkdir(path.join(root, "sub"), { recursive: true });
	await writeFile(path.join(root, ".git"), "gitdir: /trusted\n");
	await writeFile(path.join(root, "other"), "other\n");
	return { root, provider: withGitMetadataGuard(new RealFSProvider(root)) };
}

describe("workspace Git metadata guard", () => {
	it.each([
		["/.git", true],
		["/sub/.git/config", true],
		["/.GIT", true],
		["/.g\u200cit", true],
		["/.gitignore", false],
		["/.gitattributes", false],
		["/.github/workflows/ci.yml", false],
		["/a.git", false],
	])("%j names Git metadata: %s", (candidate, expected) => {
		expect(namesGitMetadata(candidate)).toBe(expected);
	});

	it("refuses every way to replace or create a .git entry", async () => {
		const { root, provider } = await workspace();
		const attempts: Record<string, () => Promise<unknown>> = {
			overwrite: () => provider.open("/.git", "w"),
			append: () => provider.open("/.git", "a"),
			readWrite: () => provider.open("/.git", "r+"),
			unlink: () => provider.unlink("/.git"),
			renameAway: () => provider.rename("/.git", "/moved"),
			renameOver: () => provider.rename("/other", "/.git"),
			hardLink: async () => provider.link?.("/.git", "/alias"),
			nestedDirectory: () => provider.mkdir("/sub/.git"),
			nestedLink: async () => provider.symlink?.("/other", "/sub/.git"),
		};
		for (const [name, attempt] of Object.entries(attempts)) {
			await expect(attempt(), name).rejects.toMatchObject({ code: "EPERM" });
		}
		expect(await readFile(path.join(root, ".git"), "utf8")).toBe(
			"gitdir: /trusted\n",
		);
	});

	it("still reads the pointer and writes ordinary files", async () => {
		const { root, provider } = await workspace();
		const pointer = await provider.open("/.git", "r");
		expect(String(await pointer.readFile("utf8"))).toBe("gitdir: /trusted\n");
		await pointer.close();
		const file = await provider.open("/.gitignore", "w");
		await file.writeFile("dist\n");
		await file.close();
		expect(await readFile(path.join(root, ".gitignore"), "utf8")).toBe(
			"dist\n",
		);
	});
});

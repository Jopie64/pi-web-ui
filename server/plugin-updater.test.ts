import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkPluginUpdates, type PluginManifestFetcher } from "./plugin-updater.js";

const dirs: string[] = [];

function setup(plugins: Array<{ id: string; version: string; source: string; sha?: string }>) {
	const root = mkdtempSync(join(tmpdir(), "keel-plugin-updates-"));
	dirs.push(root);
	const dataDir = join(root, "data");
	const pkgRoot = join(root, "pkg");
	for (const p of plugins) {
		const dir = join(dataDir, "plugins", p.id);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "manifest.json"), JSON.stringify({ id: p.id, name: p.id, version: p.version }));
		writeFileSync(join(dir, ".pi-source.json"), JSON.stringify({ source: p.source }));
		if (p.sha) writeFileSync(join(dir, ".pi-git-sha"), p.sha);
	}
	mkdirSync(join(pkgRoot, "plugins"), { recursive: true });
	return { root, dataDir, pkgRoot };
}

function writeCatalog(pkgRoot: string, entries: Array<{ id: string; version: string }>) {
	writeFileSync(join(pkgRoot, "plugins", "catalog.json"), JSON.stringify(entries));
}

afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("checkPluginUpdates", () => {
	it("远端拿不到版本时回退到随包 catalog 的版本，而不是报「检查失败」", async () => {
		const { dataDir, pkgRoot } = setup([
			{ id: "qq", version: "0.6.5", source: "xing-shuyin/keel/plugins/qq", sha: "dc749dcc97f3" },
		]);
		writeCatalog(pkgRoot, [{ id: "qq", version: "0.6.6" }]);
		const fetcher = vi.fn(async () => ({ ok: false, status: 504, json: async () => ({}) })) as PluginManifestFetcher;
		const gitExec = vi.fn(async () => ({ ok: false, stdout: "", stderr: "timeout" }));

		const [qq] = await checkPluginUpdates(dataDir, gitExec, () => "zh", { pkgRoot, fetcher });

		expect(qq?.latestVersion).toBe("0.6.6");
		expect(qq?.updatable).toBe(true);
		expect(qq?.error).toBeUndefined();
	});

	it("版本号已能定结论时不再跑 git ls-remote（同仓多插件也只跑一次）", async () => {
		const { dataDir, pkgRoot } = setup([
			{ id: "qq", version: "0.6.5", source: "xing-shuyin/keel/plugins/qq" },
			{ id: "response-speed", version: "0.3.7", source: "xing-shuyin/keel/plugins/response-speed" },
		]);
		writeCatalog(pkgRoot, [
			{ id: "qq", version: "0.6.6" },
			{ id: "response-speed", version: "0.3.7" },
		]);
		const fetcher = vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })) as PluginManifestFetcher;
		const gitExec = vi.fn(async () => ({ ok: true, stdout: "aaaaaaaaaaaa\tHEAD\n", stderr: "" }));

		const out = await checkPluginUpdates(dataDir, gitExec, () => "zh", { pkgRoot, fetcher });

		expect(out.map((p) => [p.id, p.updatable])).toEqual([
			["qq", true],
			["response-speed", false],
		]);
		expect(gitExec).not.toHaveBeenCalled();
	});

	it("没有版本号可比时回退 git sha，且同一仓库只 ls-remote 一次", async () => {
		const { dataDir, pkgRoot } = setup([
			{ id: "a", version: "1.0.0", source: "someone/repo/plugins/a" },
			{ id: "b", version: "1.0.0", source: "someone/repo/plugins/b" },
		]);
		const fetcher = vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })) as PluginManifestFetcher;
		const gitExec = vi.fn(async () => ({ ok: true, stdout: `${"b".repeat(40)}\tHEAD\n`, stderr: "" }));

		// 没有随包 catalog 版本 → 只能靠 git sha 判更新（两个插件共用同一个仓库）。
		const out = await checkPluginUpdates(dataDir, gitExec, () => "zh", { pkgRoot, fetcher });

		expect(out.map((p) => p.remoteSha)).toEqual(["bbbbbbbbbbbb", "bbbbbbbbbbbb"]);
		expect(gitExec).toHaveBeenCalledTimes(1);
	});

	it("only 只查指定插件（单个插件的「检查更新」）", async () => {
		const { dataDir, pkgRoot } = setup([
			{ id: "qq", version: "0.6.5", source: "xing-shuyin/keel/plugins/qq" },
			{ id: "response-speed", version: "0.3.7", source: "xing-shuyin/keel/plugins/response-speed" },
		]);
		writeCatalog(pkgRoot, [{ id: "qq", version: "0.6.6" }]);
		const fetcher = vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })) as PluginManifestFetcher;
		const gitExec = vi.fn(async () => ({ ok: false, stdout: "", stderr: "" }));

		const out = await checkPluginUpdates(dataDir, gitExec, () => "zh", { pkgRoot, fetcher, only: ["qq"] });

		expect(out.map((p) => p.id)).toEqual(["qq"]);
	});
});

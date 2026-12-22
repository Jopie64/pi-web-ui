/**
 * 按需依赖补装的回归：`npm install --no-save <new>` 会把已装但不在 package.json 里的依赖当
 * extraneous 删掉。QQ 语音先装 silk-wasm、豆包 AAC 再装 ffmpeg-static 时，后一次安装把
 * silk-wasm 整个目录 prune 走，已 import 的模块懒读 lib/silk.wasm 就报 ENOENT。
 *
 * 这里用 mock 的 runProcess 检查：补装时已装运行时依赖必须进同一次 install 参数；并发补装
 * 同一插件目录必须串行，且后一次要把前一次装好的依赖继续带上。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./run-process.js", () => ({ runProcess: vi.fn() }));

import { ensurePluginDeps } from "./plugin-facilities.js";
import { runProcess } from "./run-process.js";

const mockRunProcess = vi.mocked(runProcess);
const dirs: string[] = [];

function makePluginDir(pkg: Record<string, unknown> = { name: "probe", private: true }): string {
	const dir = mkdtempSync(join(tmpdir(), "plugin-deps-"));
	dirs.push(dir);
	writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
	return dir;
}

function writePkg(dir: string, name: string, version: string): void {
	const pkgDir = join(dir, "node_modules", ...name.split("/"));
	mkdirSync(pkgDir, { recursive: true });
	writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name, version, main: "index.js" }));
	writeFileSync(join(pkgDir, "index.js"), "module.exports = {};\n");
}

function installSpecs(args: readonly string[]): string[] {
	return args.slice(4).filter((arg) => !arg.startsWith("--"));
}

function fakeInstall(dir: string, args: readonly string[]): void {
	for (const spec of installSpecs(args)) {
		const at = spec.lastIndexOf("@");
		const name = at > 0 ? spec.slice(0, at) : spec;
		const version = at > 0 ? spec.slice(at + 1) : "1.0.0";
		writePkg(dir, name, version);
	}
}

afterEach(() => {
	mockRunProcess.mockReset();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("插件按需依赖补装", () => {
	it("补装新依赖时把已装运行时依赖一并交给 npm（含 scoped），不让它们被 prune", async () => {
		const dir = makePluginDir();
		writePkg(dir, "silk-wasm", "3.7.1");
		writePkg(dir, "@scope/helper", "1.2.3");
		mockRunProcess.mockImplementation(async (opts) => {
			fakeInstall(dir, opts.args ?? []);
			return { code: 0, stdout: "", stderr: "", timedOut: false, aborted: false } as any;
		});

		await expect(ensurePluginDeps(dir, ["ffmpeg-static@5.3.0"])).resolves.toBe(true);
		const specs = installSpecs(mockRunProcess.mock.calls[0]![0].args ?? []);
		expect(specs).toEqual(expect.arrayContaining(["ffmpeg-static@5.3.0", "silk-wasm@3.7.1", "@scope/helper@1.2.3"]));
	});

	it("同名升级以本次 spec 为准；package.json 已声明的依赖不重复传", async () => {
		const dir = makePluginDir({ name: "probe", private: true, dependencies: { declared: "^1.0.0" } });
		writePkg(dir, "declared", "1.0.0");
		writePkg(dir, "silk-wasm", "3.7.0");
		mockRunProcess.mockImplementation(async (opts) => {
			for (const spec of installSpecs(opts.args ?? [])) {
				const at = spec.lastIndexOf("@");
				writePkg(dir, spec.slice(0, at), spec.slice(at + 1));
			}
			return { code: 0, stdout: "", stderr: "", timedOut: false, aborted: false } as any;
		});

		await expect(ensurePluginDeps(dir, ["silk-wasm@3.7.1"])).resolves.toBe(true);
		const specs = installSpecs(mockRunProcess.mock.calls[0]![0].args ?? []);
		expect(specs).toContain("silk-wasm@3.7.1");
		expect(specs).not.toContain("silk-wasm@3.7.0");
		expect(specs).not.toContain("declared@1.0.0");
	});

	it("同一插件目录的并发补装串行，后一次保留前一次装好的依赖", async () => {
		const dir = makePluginDir();
		let releaseFirst!: () => void;
		let firstStarted!: () => void;
		const firstBlocked = new Promise<void>((resolve) => {
			firstStarted = resolve;
		});
		let blockFirst = true;
		mockRunProcess.mockImplementation(async (opts) => {
			const args = opts.args ?? [];
			if (blockFirst && installSpecs(args).includes("alpha@1.0.0")) {
				blockFirst = false;
				firstStarted();
				await new Promise<void>((resolve) => {
					releaseFirst = resolve;
				});
			}
			fakeInstall(dir, args);
			return { code: 0, stdout: "", stderr: "", timedOut: false, aborted: false } as any;
		});

		const first = ensurePluginDeps(dir, ["alpha@1.0.0"]);
		await firstBlocked;
		const second = ensurePluginDeps(dir, ["beta@1.0.0"]);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(mockRunProcess).toHaveBeenCalledTimes(1);
		releaseFirst();

		await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
		expect(mockRunProcess).toHaveBeenCalledTimes(2);
		const secondSpecs = installSpecs(mockRunProcess.mock.calls[1]![0].args ?? []);
		expect(secondSpecs).toEqual(expect.arrayContaining(["beta@1.0.0", "alpha@1.0.0"]));
	});
});

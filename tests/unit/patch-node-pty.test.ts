import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyNodePtyPatches } from "../../server/patch-node-pty.js";

const AGENT_REL = "lib/windowsPtyAgent.js";
const indent = (n: number) => " ".repeat(n);

const SOCKET_HANDLER = [
	`${indent(16)}this._outSocket.on('data', function () {`,
	`${indent(20)}_this._conoutSocketWorker.dispose();`,
	`${indent(16)});`,
].join("\n");

const OLD_DLL_KILL = [
	`${indent(16)}this._inSocket.destroy();`,
	`${indent(16)}this._ptyNative.kill(this._pty, this._useConptyDll);`,
	SOCKET_HANDLER,
].join("\n");

const PATCHED_DLL_KILL = [
	`${indent(16)}this._inSocket.destroy();`,
	`${indent(16)}this._ptyNative.kill(this._pty, this._useConptyDll);`,
	`${indent(16)}this._conoutSocketWorker.dispose();`,
	SOCKET_HANDLER,
].join("\n");

const IMMEDIATE_DISPOSE =
	/this\._inSocket\.destroy\(\);\n\s*this\._ptyNative\.kill\(this\._pty, this\._useConptyDll\);\n(?:\s*\/\/[^\n]*\n)?\s*this\._conoutSocketWorker\.dispose\(\);/;

const FIXTURE_SOURCE = [
	"WindowsPtyAgent.prototype.kill = function () {",
	`${indent(8)}if (this._useConpty) {`,
	`${indent(12)}if (!this._useConptyDll) {`,
	`${indent(16)}this._ptyNative.kill(this._pty, this._useConptyDll);`,
	`${indent(16)}this._conoutSocketWorker.dispose();`,
	`${indent(12)}}`,
	`${indent(12)}else {`,
	`${indent(16)}// Close the input write handle to signal the end of session.`,
	OLD_DLL_KILL,
	`${indent(12)}}`,
	`${indent(8)}}`,
	"};",
].join("\n");

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureDir(source?: string): string {
	const dir = mkdtempSync(join(tmpdir(), "patch-node-pty-"));
	tempDirs.push(dir);
	if (source !== undefined) {
		mkdirSync(join(dir, "lib"), { recursive: true });
		writeFileSync(join(dir, AGENT_REL), source);
	}
	return dir;
}

describe("node-pty 补丁（#1191）", () => {
	it("DLL kill 分支补上立即 dispose，并保留 _outSocket data 排空回调", () => {
		const dir = fixtureDir(FIXTURE_SOURCE);
		const file = join(dir, AGENT_REL);
		applyNodePtyPatches(dir);
		const patched = readFileSync(file, "utf8");
		expect(patched).toMatch(IMMEDIATE_DISPOSE);
		expect(patched).toContain(SOCKET_HANDLER);
		expect(patched).not.toContain(OLD_DLL_KILL);
		// 非 DLL 分支原有的 dispose 保留，DLL 分支立即 dispose + data 回调共 3 处。
		expect(patched.split("_conoutSocketWorker.dispose()").length - 1).toBe(3);
	});

	it("重复应用幂等，不会重复插入 dispose", () => {
		const dir = fixtureDir(FIXTURE_SOURCE);
		const file = join(dir, AGENT_REL);
		applyNodePtyPatches(dir);
		const first = readFileSync(file, "utf8");
		applyNodePtyPatches(dir);
		expect(readFileSync(file, "utf8")).toBe(first);
	});

	it("已打过补丁的源码原样不动", () => {
		const alreadyPatched = FIXTURE_SOURCE.replace(OLD_DLL_KILL, PATCHED_DLL_KILL);
		const dir = fixtureDir(alreadyPatched);
		const file = join(dir, AGENT_REL);
		applyNodePtyPatches(dir);
		expect(readFileSync(file, "utf8")).toBe(alreadyPatched);
	});

	it("文件缺失或源码形状不认识时安静跳过", () => {
		const missing = fixtureDir();
		expect(() => applyNodePtyPatches(missing)).not.toThrow();
		expect(existsSync(join(missing, AGENT_REL))).toBe(false);

		const unknownSource = "WindowsPtyAgent.prototype.kill = function () {};\n";
		const unknown = fixtureDir(unknownSource);
		expect(() => applyNodePtyPatches(unknown)).not.toThrow();
		expect(readFileSync(join(unknown, AGENT_REL), "utf8")).toBe(unknownSource);
	});

	it("当前安装的 node-pty 副本已被打上补丁（上游改源码会因打不中而红）", () => {
		// 模块导入时已按真实安装目录应用补丁；这里只读检查，不改磁盘。
		const require = createRequire(import.meta.url);
		const pkgDir = dirname(dirname(require.resolve("node-pty")));
		const src = readFileSync(join(pkgDir, AGENT_REL), "utf8");
		expect(src).toMatch(IMMEDIATE_DISPOSE);
	});
});

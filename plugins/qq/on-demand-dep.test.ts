/**
 * 运行时依赖取用的回归（QQ 语音报「Cannot find package '…/silk-wasm/index.js'」的根因）：
 * Node 会把「装之前」的解析失败缓存在进程里，装完之后裸 import / require.resolve 依旧失败。
 * 这里在一个真实子进程里复现：先失败一次 → 再落盘依赖 → importOnDemand 必须能取到。
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { entryFromPackageJson, importOnDemand } from "./on-demand-dep.mjs";

const HELPER_URL = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "on-demand-dep.mjs")).href;

describe("QQ 运行时依赖导入", () => {
	it("依赖在解析失败之后才装上，同一进程里仍能导入", () => {
		const dir = mkdtempSync(join(tmpdir(), "qq-on-demand-"));
		const script = join(dir, "scenario.mjs");
		writeFileSync(
			script,
			`import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.cwd();
try {
	await import("late-dep");
	console.log("first import unexpectedly ok");
} catch {
	console.log("first import failed (cached for this process)");
}
mkdirSync(join(dir, "node_modules/late-dep/lib"), { recursive: true });
writeFileSync(join(dir, "node_modules/late-dep/package.json"), JSON.stringify({ name: "late-dep", version: "1.0.0", main: "lib/index.cjs" }));
writeFileSync(join(dir, "node_modules/late-dep/lib/index.cjs"), "module.exports = { value: 'late-ok' };");
const { importOnDemand } = await import(process.env.HELPER_URL);
const mod = await importOnDemand({ dir, ensureDeps: async () => true }, "late-dep");
console.log("recovered:", (mod.default ?? mod).value);
`,
		);
		const res = spawnSync(process.execPath, [script], {
			cwd: dir,
			env: { ...process.env, HELPER_URL },
			encoding: "utf8",
		});
		expect(res.stderr).toBe("");
		expect(res.stdout).toContain("first import failed");
		expect(res.stdout).toContain("recovered: late-ok");
	});

	it("ensureDeps 判定失败时返回 null，交给调用方报错", async () => {
		await expect(importOnDemand({ ensureDeps: async () => false }, "whatever")).resolves.toBeNull();
	});

	it("entryFromPackageJson 认 exports / main / index.js，找不到返回空串", () => {
		const pkgDir = mkdtempSync(join(tmpdir(), "qq-pkg-"));
		// 没有 package.json 不等于「装好了」：不猜 index.js，交给调用方报错。
		expect(entryFromPackageJson(pkgDir)).toBe("");
		writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "x" }));
		expect(entryFromPackageJson(pkgDir)).toBe("");
		writeFileSync(join(pkgDir, "index.js"), "");
		expect(entryFromPackageJson(pkgDir)).toBe(join(pkgDir, "index.js"));
		writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ main: "lib/main.cjs" }));
		expect(entryFromPackageJson(pkgDir)).toBe(join(pkgDir, "index.js"));
		mkdirSync(join(pkgDir, "lib"));
		writeFileSync(join(pkgDir, "lib/main.cjs"), "");
		expect(entryFromPackageJson(pkgDir)).toBe(join(pkgDir, "lib/main.cjs"));
		writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ exports: { ".": { import: "./dist/index.mjs" } } }));
		mkdirSync(join(pkgDir, "dist"));
		writeFileSync(join(pkgDir, "dist/index.mjs"), "");
		expect(entryFromPackageJson(pkgDir)).toBe(join(pkgDir, "dist/index.mjs"));
	});
});

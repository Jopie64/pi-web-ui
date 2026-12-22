import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkWorkspaceRuntimeDeps, undeclaredWorkspaceDeps } from "./lib/npm-manifest.mjs";
import { bareRuntimeImports, undeclaredDistImports } from "./lib/npm-tarball.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("工作区运行时依赖 ⊆ 根 package.json（#1228）", () => {
	it("当前仓库：keel-engine 的依赖已经全部写进根清单", () => {
		const { missing } = checkWorkspaceRuntimeDeps(repoRoot);
		expect(missing).toEqual([]);
	});

	it("根清单没声明就报出来；optional / peer 也算声明过", () => {
		expect(undeclaredWorkspaceDeps({ dependencies: { a: "^1" } }, { a: "^1", b: "^2" })).toEqual(["b"]);
		expect(
			undeclaredWorkspaceDeps(
				{ dependencies: {}, optionalDependencies: { b: "*" }, peerDependencies: { c: "*" } },
				{ b: "^1", c: "^1" },
			),
		).toEqual([]);
	});
});

describe("dist 裸包 import 必须在 package.json 声明", () => {
	it("收静态 / 副作用 / 动态 import / require，忽略相对路径、内置模块与注释", () => {
		const source = `
			import { a } from "@scope/pkg/sub/path";
			export { b } from "plain-pkg";
			import "side-effect-pkg";
			const dyn = await import("dyn-pkg");
			const cjs = require("cjs-pkg");
			import fs from "node:fs";
			import path from "path";
			import rel from "./rel.js";
			/* import fake from "commented-pkg"; */
			// import fake2 from "line-commented-pkg";
		`;
		expect([...bareRuntimeImports(source)].sort()).toEqual(
			["@scope/pkg", "cjs-pkg", "dyn-pkg", "plain-pkg", "side-effect-pkg"].sort(),
		);
	});

	it("只报 dist 里有、声明里没有的包，并带上首个命中文件", () => {
		const pkg = { dependencies: { declared: "^1" }, optionalDependencies: { opt: "^1" }, peerDependencies: {} };
		const missing = undeclaredDistImports(pkg, [
			["dist/server/a.js", 'import x from "declared"; import y from "opt"; import z from "missing-pkg";'],
			["dist/keel-engine/b.js", 'import q from "missing-pkg"; import r from "other-missing";'],
		]);
		expect(missing).toEqual([
			{ name: "missing-pkg", sample: "dist/server/a.js" },
			{ name: "other-missing", sample: "dist/keel-engine/b.js" },
		]);
	});
});

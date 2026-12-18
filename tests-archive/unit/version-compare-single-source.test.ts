/**
 * 版本号比较单源守卫（docs/archive/single-source-remediation.md 批次 G2）。
 *
 * 这条判定曾有 8 份实现，语义已经分叉：`update-check` 只比三段数字、
 * `desktop/runtime-manifest` 直接丢掉预发布标签，于是「已装 `1.0.0-rc.1`、清单 `1.0.0`」
 * 被防降级闸门判成「不更高」而拒绝升级，预发布版永远升不到正式版。
 *
 * 单源：`shared/version-compare.ts`；`bin/` 与 `scripts/` 是纯 .mjs，走生成镜像件
 * `bin/lib/version-compare.mjs`（与 dist 逐字节一致，守卫见 `bin-mirror.test.ts`）。
 * `bin/lib/cli-upgrade.mjs` 允许保留一层**严格包装**：它要 `keel upgrade` 对非法 semver 报错。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compareVersions, isNewerVersion, parseSemver } from "../../shared/version-compare.js";
import { compareVersions as cliCompare } from "../../bin/lib/cli-upgrade.mjs";
import { compareVersions as npmScriptCompare } from "../../scripts/lib/npm-version.mjs";
import { compareVersions as desktopManifestCompare } from "../../desktop/runtime-manifest.js";
import { compareVersions as desktopKernelCompare } from "../../desktop/kernel-upgrade.js";
import { compareVersions as serverUpdateCheckCompare } from "../../server/update-check.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function source(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

/** 生产源码：只扫这五个目录的 .ts/.mjs（跳过 node_modules / dist）。 */
function productionFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
		const rel = `${dir}/${entry.name}`;
		if (entry.isDirectory()) {
			if (entry.name === "node_modules" || entry.name === "dist") continue;
			productionFiles(rel, out);
		} else if (/\.(ts|mjs)$/.test(entry.name)) {
			out.push(rel);
		}
	}
	return out;
}

/** 允许出现 `function compareVersions` 的文件。 */
const DEFINERS = [
	"shared/version-compare.ts",
	"bin/lib/version-compare.mjs", // 生成镜像件
	"bin/lib/cli-upgrade.mjs", // 严格包装（非法 semver 直接抛错）
];

/** 必须走单源（或镜像件）的调用方。 */
const CONSUMERS = [
	["server/update-check.ts", "shared/version-compare.js"],
	["server/plugin-updater.ts", "shared/version-compare.js"],
	["server/sdk-origin.ts", "shared/version-compare.js"],
	["desktop/runtime-manifest.ts", "shared/version-compare.js"],
	["desktop/kernel-upgrade.ts", "shared/version-compare.js"],
	["scripts/lib/npm-version.mjs", "version-compare.mjs"],
	["scripts/ensure-latest-engine.mjs", "version-compare.mjs"],
	["bin/lib/cli-upgrade.mjs", "version-compare.mjs"],
];

describe("版本比较：单源", () => {
	it("语义（含预发布：`rc.1 < 1.0.0`，数字段 < 字母段）", () => {
		expect(compareVersions("0.122.0", "0.121.9")).toBe(1);
		expect(compareVersions("1.0.0", "1.0.0-beta.1")).toBe(1);
		expect(compareVersions("1.0.0-beta.1", "1.0.0")).toBe(-1);
		expect(compareVersions("1.0.0-rc.2", "1.0.0-rc.1")).toBe(1);
		expect(compareVersions("1.0.0-rc.1", "1.0.0-beta.9")).toBe(1);
		expect(compareVersions("v1.2.3", "1.2.3+build.7")).toBe(0);
		expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
		// 宽容：非法/空串按 0 处理，不把更新检查弄崩。
		expect(compareVersions("", "")).toBe(0);
		expect(compareVersions("x.y.z", "0.0.0")).toBe(0);
		expect(isNewerVersion("1.0.0", "1.0.0-rc.1")).toBe(true);
		expect(parseSemver("1.2.3-rc.1+build")).toEqual({ core: [1, 2, 3], prerelease: ["rc", "1"] });
		expect(parseSemver("nope")).toBeNull();
	});

	it("仓里只有这三处能出现 compareVersions 的实现（单源 + 镜像 + CLI 严格包装）", () => {
		const definers = ["shared", "server", "desktop", "scripts", "bin"]
			.flatMap((dir) => productionFiles(dir))
			.filter((rel) => /function compareVersions\s*\(/.test(source(rel)))
			.sort();
		expect(definers).toEqual([...DEFINERS].sort());
	});

	it("调用方都真的引了单源（或镜像件）", () => {
		const missing = CONSUMERS.filter(([rel, spec]) => !source(rel).includes(spec)).map(([rel]) => rel);
		expect(missing).toEqual([]);
	});

	it("各导出面语义一致（同一份实现，不是同名不同算法）", () => {
		for (const impl of [
			cliCompare,
			npmScriptCompare,
			desktopManifestCompare,
			desktopKernelCompare,
			serverUpdateCheckCompare,
		]) {
			expect(impl("1.0.0-rc.1", "1.0.0")).toBe(-1);
			expect(impl("0.128.0", "0.127.9")).toBe(1);
		}
	});

	it("镜像件带生成头（手改会立刻被 bin-mirror 守卫抓住）", () => {
		expect(source("bin/lib/version-compare.mjs").startsWith("// AUTO-GENERATED FILE — 不要手改。")).toBe(true);
	});
});

/**
 * 发版文档 ↔ 工作流 / 脚本 的一致性守卫。
 *
 * 为什么需要：发版路径的**事实源是可执行工件**——`.github/workflows/*.yml` 的 `on:` 触发、
 * `package.json` 的 scripts。`docs/archive/release.md` 只是它们的投影，投影一漂，人就会照着错的做一遍
 * （0.134.0 实测：文档写「npm 发布是整条流程里唯一必须本地带 OTP 手动跑的步骤」，
 * 实际 `v*` tag 一推就由 `npm-release.yml` 走 OIDC 自动发布，本地根本不需要 OTP）。
 *
 * 这里不比较措辞，只钉三件会被说错的事实：
 * 1. 每个由 `v*` tag 触发的工作流都在文档里被点名（漏一个 = 有人不知道它会跑）；
 * 2. 文档提到的 workflow 路径、`npm run <script>` 都真实存在（命令/文件名不会被写坏）；
 * 3. 文档必须写清「npm 随 tag 自动发」（OIDC），且不许再出现「npm 是唯一必须手动跑的步骤」这类旧结论。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DOC = "docs/archive/release.md";
const WORKFLOWS = join(ROOT, ".github/workflows");
const doc = readFileSync(join(ROOT, DOC), "utf8");
const scripts = Object.keys(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts ?? {});

/** `on:` 里 `push.tags` 命中 `v*` 的工作流：tag 一推就会跑的那批。 */
function tagTriggeredWorkflows(): string[] {
	return readdirSync(WORKFLOWS)
		.filter((name) => name.endsWith(".yml"))
		.filter((name) => {
			const header = readFileSync(join(WORKFLOWS, name), "utf8").split(/^jobs:/m)[0] ?? "";
			return /^\s*push:/m.test(header) && /^\s*-\s*"v\*"\s*$/m.test(header);
		})
		.sort();
}

describe("发版文档与可执行工件一致", () => {
	it("v* tag 会触发的每个工作流都在发布文档里点名", () => {
		const tagWorkflows = tagTriggeredWorkflows();
		// 守卫自身的前提：至少要能看到那几条「tag 即发版」的工作流，否则解析坏了会静默通过。
		expect(tagWorkflows.length).toBeGreaterThanOrEqual(5);
		const missing = tagWorkflows.filter((name) => !doc.includes(name));
		expect(missing, `docs/archive/release.md 没提这些 tag 触发的工作流：${missing.join(", ")}`).toEqual([]);
	});

	it("文档里点到的 workflow 路径都真实存在", () => {
		const referenced = new Set([...doc.matchAll(/\.github\/workflows\/([A-Za-z0-9._-]+\.yml)/g)].map((m) => m[1]));
		expect(referenced.size).toBeGreaterThan(0);
		const missing = [...referenced].filter((name) => !existsSync(join(WORKFLOWS, name)));
		expect(missing, `docs/archive/release.md 引用了不存在的 workflow：${missing.join(", ")}`).toEqual([]);
	});

	it("文档里的 `npm run <script>` 都能在 package.json 找到", () => {
		const used = new Set([...doc.matchAll(/npm run ([a-z0-9:._-]+)/g)].map((m) => m[1]));
		const missing = [...used].filter((name) => !scripts.includes(name));
		expect(missing, `docs/archive/release.md 写了不存在的脚本：${missing.join(", ")}`).toEqual([]);
	});

	it("npm 的发布路径写的是「tag 触发 + OIDC 自动发布」", () => {
		// 这三条是「自动发」的最小事实：谁触发、怎么授权、发什么文件。
		expect(doc).toContain("npm-release.yml");
		expect(doc).toMatch(/OIDC/);
		expect(doc).toMatch(/Trusted Publishing/i);
	});

	it("不许再出现「npm 是唯一必须手动跑的步骤」这类旧结论", () => {
		const stale = doc
			.split("\n")
			.filter((line) => /唯一/.test(line) && /(OTP|手动)/.test(line) && /npm/i.test(line))
			.map((line) => line.trim());
		expect(stale, "npm 现在随 tag 自动发（OIDC）；手动 `release:npm` 只是兜底，不能写成唯一路径").toEqual([]);
	});

	it("外部 pin 的探活守卫在位（脚本 + 定时工作流）", () => {
		expect(existsSync(join(ROOT, "scripts/check-release-pins.mjs"))).toBe(true);
		const drift = readFileSync(join(WORKFLOWS, "pin-drift.yml"), "utf8");
		expect(drift).toContain("scripts/check-release-pins.mjs");
		expect(drift).toMatch(/^\s*schedule:/m);
	});
});

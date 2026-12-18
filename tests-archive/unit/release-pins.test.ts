/**
 * 发版外部 pin 探活的守卫（脚本本体是 `scripts/check-release-pins.mjs`，定时跑在 `pin-drift.yml`）。
 *
 * 守两件事：
 * 1. **值只有一份**：版本号住在各自单源里（`scripts/ffmpeg-build.json`、`scripts/bash-build.json`、
 *    `mobile/local-engine/runtime/build-runtime.sh`），探活脚本只读不抄——抄一份就等于埋了第二个真相源，
 *    改单源忘了抄的那天，探活会对着一个早就没人用的版本说「在线」。
 * 2. **它真的会跑**：定时工作流必须存在、带 `schedule:` 且调用这个脚本；否则腐烂只能等发版时发现
 *    （0.134.0：FFmpeg autobuild 与 proot 两条 pin 同时 404，CI 全绿也看不出来）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const script = read("scripts/check-release-pins.mjs");
const workflow = read(".github/workflows/pin-drift.yml");

/** 与脚本里 `shellPin()` 同一口径：`${NAME:-默认值}` 的默认值。 */
const shellPin = (text: string, name: string) => text.match(new RegExp(`\\$\\{${name}:-([^}]+)\\}`))?.[1];

describe("发版 pin 探活", () => {
	it("版本号只从单源读，脚本里不抄第二份", () => {
		for (const source of [
			"scripts/ffmpeg-build.json",
			"scripts/bash-build.json",
			"mobile/local-engine/runtime/build-runtime.sh",
		]) {
			expect(script, `探活脚本没读 ${source}`).toContain(source);
		}
		// 硬编码的 autobuild tag / 四段版本号 = 第二个真相源，禁。
		expect(script).not.toMatch(/autobuild-\d{4}-\d{2}-\d{2}/);
		expect(script).not.toMatch(/\b\d+\.\d+\.\d+\.\d+\b/);
	});

	it("能从单源解析出真实的 pin（与文件内容一一对应）", () => {
		const runtime = read("mobile/local-engine/runtime/build-runtime.sh");
		const proot = shellPin(runtime, "PROOT_VERSION");
		expect(proot).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
		expect(script).toContain("PROOT_VERSION");
		expect(script).toContain("LIBTALLOC_VERSION");
		expect(script).toContain("LIBSHMEM_VERSION");

		const ffmpeg = JSON.parse(read("scripts/ffmpeg-build.json"));
		const bash = JSON.parse(read("scripts/bash-build.json"));
		expect(ffmpeg.url).toMatch(/^https:\/\//);
		expect(bash.url).toMatch(/^https:\/\//);
	});

	it("定时工作流真的会调它", () => {
		expect(workflow).toContain("scripts/check-release-pins.mjs");
		expect(workflow).toMatch(/^\s*schedule:/m);
		expect(workflow).toMatch(/cron:/);
	});
});

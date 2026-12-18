/**
 * 插件代码目录 / bash 默认超时文案的单源守卫（docs/archive/single-source-remediation.md 批次 E）。
 *
 * E1：`plugin-paths.ts` 是「代码目录 vs 状态目录」的单源，但物化 / 更新 / 安装 / 列举
 * 曾各自 `join(dataDir, "plugins", id)`——目录规则一改，四条路径各走各的。
 * E2：`bash-timeout.ts` 是默认超时的单源，模型可见文案却把 `120` 写死；
 * 改默认值后提示词会对模型撒谎。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_BASH_TIMEOUT_SEC } from "../../server/bash-timeout.js";
import { pluginCodeDir, pluginsRootDir } from "../../server/plugin-paths.js";
import { BASH_PARAMETERS, BASH_PROMPT_GUIDELINES } from "../../server/tool-prompts.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function source(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

describe("插件代码目录：单源", () => {
	const consumers = [
		"server/plugin-bundled.ts",
		"server/plugin-updater.ts",
		"server/plugin-installer.ts",
		"server/dispatch-plugin-handlers.ts",
	];

	it("路径形态只有 plugin-paths 说了算", () => {
		expect(pluginCodeDir("/data", "demo")).toBe(join("/data", "plugins", "demo"));
		expect(pluginsRootDir("/data")).toBe(join("/data", "plugins"));
	});

	it("使用方不再自己 join dataDir/plugins", () => {
		const offenders = consumers.filter((rel) => /join\(\s*dataDir\s*,\s*"plugins"/.test(source(rel)));
		expect(offenders, "改用 pluginCodeDir / pluginsRootDir").toEqual([]);
	});
});

describe("bash 默认超时：文案跟着常量走", () => {
	it("提示词与参数说明里都是常量插值，不是手写数字", () => {
		const guidelines = BASH_PROMPT_GUIDELINES.join("\n");
		expect(guidelines).toContain(`defaults to ${DEFAULT_BASH_TIMEOUT_SEC}s`);
		const timeoutParam = BASH_PARAMETERS.properties.timeout as unknown as { description?: string };
		expect(timeoutParam.description).toContain(`default ${DEFAULT_BASH_TIMEOUT_SEC}`);
	});

	it("改默认值时文案不会留在旧数字上", () => {
		expect(DEFAULT_BASH_TIMEOUT_SEC).toBe(120);
		const text = source("server/tool-prompts.ts");
		expect(text).not.toMatch(/defaults to 120s/);
		expect(text).not.toMatch(/default 120;/);
	});
});

/**
 * QQ 设置面板的保存路径只有一条（守卫）：
 * 以前模型区另挂一个「保存配置」按钮、两条路径各拼一份 config，页脚那份漏了
 * model / thinkingLevel / bindActive —— 改完模型点页脚「保存配置」等于把旧值写回服务器。
 * 这里盯死两件事：面板里只有一个 save_config 出口；那份 config 一定带上模型三件套。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ENTRY = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "client", "entry.mjs"), "utf8");

describe("QQ 设置面板保存", () => {
	it("只有一个 save_config 出口（设置面板只有一条保存路径）", () => {
		const calls = ENTRY.match(/sendHost\("save_config"/g) ?? [];
		expect(calls).toHaveLength(1);
	});

	it("保存的那份 config 覆盖模型 / 思考强度 / 遥控器模式", () => {
		const start = ENTRY.indexOf("function readConfigForm()");
		expect(start).toBeGreaterThan(-1);
		const body = ENTRY.slice(start, ENTRY.indexOf("\n\t\t}", start));
		expect(body).toMatch(/model:\s*modelInputEl\.value\.trim\(\)/);
		expect(body).toMatch(/thinkingLevel:\s*thinkingSelectEl\.value\.trim\(\)/);
		expect(body).toMatch(/bindActive:\s*Boolean\(bindActiveCheckEl\.checked\)/);
	});

	it("模型区不再另挂一个「保存配置」按钮", () => {
		expect(ENTRY).not.toContain("qq-model-save");
	});
});

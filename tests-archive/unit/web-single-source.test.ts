/**
 * web 侧单源守卫（docs/archive/single-source-remediation.md 批次 D）。
 *
 * 三条都曾经是「同一能力两份实现」，而且都有过“副本先漂移”的迹象：
 * 1. `formatDuration`：`tool-time.ts` 是单源，`toolcall-helpers.ts` 整段复制过一份（同文件还 import 了单源版）；
 * 2. 界面语言存储键：`i18n.tsx` 与 `ui-locale.ts` 各声明 `pi-web-ui:lang`；
 * 3. 叠栈浮层 z-index：`overlay-stack.ts` 从 100000 起发放，组件里仍写死 1200 / 9999。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function source(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

describe("web 单源：时长格式化", () => {
	it("formatDuration 只在 tool-time.ts 定义一次", () => {
		const definers = [
			"web/src/tool-time.ts",
			"web/src/features/toolcall/toolcall-helpers.ts",
			"web/src/components/ToolCallBlock.tsx",
		].filter((rel) => /export function formatDuration\b|export \{ formatDuration \}/.test(source(rel)));
		expect(definers).toEqual(["web/src/tool-time.ts"]);
	});
});

describe("web 单源：界面语言存储键", () => {
	it("pi-web-ui:lang 只在一处声明", () => {
		const owners = ["web/src/i18n.tsx", "web/src/ui-locale.ts"].filter((rel) =>
			source(rel).includes('"pi-web-ui:lang"'),
		);
		expect(owners).toEqual(["web/src/ui-locale.ts"]);
	});

	it("i18n 读写的都是 ui-locale 的口", () => {
		const text = source("web/src/i18n.tsx");
		expect(text).toContain("readSavedLocale");
		expect(text).toContain("saveLocale");
	});
});

describe("web 单源：叠栈浮层层级", () => {
	/** 三位数以上的 z-index 只可能是「挑一个大数字压住别人」，一律走叠栈；个位数是组件内局部叠层，合法。 */
	it("组件里没有写死的三位数以上 zIndex", () => {
		const files = [
			"web/src/components/Dropdown.tsx",
			"web/src/components/ModelPickerModal.tsx",
			"web/src/components/settings/SkillsTab.tsx",
		];
		const offenders = files.filter((rel) => /zIndex:\s*[1-9]\d{2,}/.test(source(rel)));
		expect(offenders, "改用 useOverlayZIndex()").toEqual([]);
	});
});

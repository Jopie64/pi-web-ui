import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readStylesCss } from "./helpers/styles-css.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MESSAGES_CSS = readStylesCss(join(ROOT, "web/src/styles.css")).replace(/\/\*[\s\S]*?\*\//g, "");
const LAZY_HOOK = readFileSync(join(ROOT, "web/src/features/messages/list/use-lazy-window.ts"), "utf8");
const HOOK_NO_COMMENT = LAZY_HOOK.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

/**
 * #1117：巨型消息反复「有字↔无字」。根因是两个权威打架——
 * 浏览器 (`content-visibility`) 与懒挂载各自决定「该不该渲染 / 多高」，
 * 且显隐改变布局后没人补偿视口。这组守卫钉死「只有一个权威」。
 */
describe("虚拟布局的单一权威", () => {
	it("被测量的子树禁用 content-visibility / contain-intrinsic-size", () => {
		// 这两条会让「已挂载」的项按内在尺寸参与布局：测出来的高度不是真实高度，
		// 占位与真身开始各说各话，`getPlaceholderHeight` 的缓存会被污染。
		expect(MESSAGES_CSS).not.toMatch(/content-visibility/);
		expect(MESSAGES_CSS).not.toMatch(/contain-intrinsic-size/);
	});

	it("滚动锚点只允许「关掉浏览器锚定」，补偿由测量点唯一负责", () => {
		expect(MESSAGES_CSS).not.toMatch(/overflow-anchor\s*:\s*auto/);
		// 高度变化的补偿点必须只有一处，且必须让位于分页 settle 环。
		const shifts = HOOK_NO_COMMENT.match(/scrollTop\s*\+=/g) ?? [];
		expect(shifts.length).toBe(1);
		expect(HOOK_NO_COMMENT).toMatch(/suspendRef\?\.current/);
	});

	it("高度写入只有 applyHeight 一个入口，且只认已挂载元素", () => {
		const writes = HOOK_NO_COMMENT.match(/heightMetaRef\.current\.set\(/g) ?? [];
		expect(writes.length).toBe(1);
		expect(HOOK_NO_COMMENT).toMatch(/dataset\.lazyShown === "1"/);
		// 首测按「刚才占位占的高度」补，之后按上一次实测补。
		expect(HOOK_NO_COMMENT).toMatch(/freshRef\.current\.delete\(id\) \? applied : /);
	});

	it("显隐判定只有 visibilityDecision 一份（observer 不再自带规则）", () => {
		expect(HOOK_NO_COMMENT).toMatch(/visibilityDecision\(/);
		expect(HOOK_NO_COMMENT.match(/visibilityDecision\(/g)?.length).toBe(1);
	});
});

/**
 * 窗口级快捷键的**唯一判定**（`desktop/window-shortcuts.ts`）单测。
 *
 * 为什么值得一测：判定的正确性一半来自「顺序」（F5 不带修饰键，必须排在修饰键门槛之前），
 * 而三处挂载点（壳页面 / 每个标签页 / Agent 视图）都靠这段纯函数分派 —— 顺序一旦被重构掉，
 * 界面不会报错，只是按键静默失灵，人工很难发现。
 */
import { describe, expect, it } from "vitest";
import {
	clampZoomLevel,
	matchWindowShortcut,
	ZOOM_LEVEL_MAX,
	ZOOM_LEVEL_MIN,
	type ShortcutContext,
	type ShortcutInput,
} from "../../desktop/window-shortcuts.js";

const key = (over: Partial<ShortcutInput> = {}): ShortcutInput => ({
	type: "keyDown",
	key: "a",
	control: false,
	meta: false,
	shift: false,
	alt: false,
	...over,
});

/** 默认上下文：焦点在浏览器标签页（既不是壳页面也不是 Agent 视图）。 */
const tab: ShortcutContext = { agentView: false, shellView: false, mode: "browser" };
const shell: ShortcutContext = { agentView: false, shellView: true, mode: "browser" };
const agent: ShortcutContext = { agentView: true, shellView: false, mode: "agent" };

describe("窗口级快捷键判定（单源）", () => {
	it("刷新：F5 不需要修饰键，Ctrl+R 需要；按住不放不连刷", () => {
		expect(matchWindowShortcut(key({ key: "F5" }), tab)).toEqual({ action: "reload" });
		expect(matchWindowShortcut(key({ key: "r", control: true }), tab)).toEqual({ action: "reload" });
		expect(matchWindowShortcut(key({ key: "r", meta: true }), tab)).toEqual({ action: "reload" });
		// F5 命中必须在「带修饰键」门槛之前 —— 这是整段逻辑的顺序依赖
		expect(matchWindowShortcut(key({ key: "F5", control: true }), agent)).toEqual({ action: "reload" });
		// 按住 F5 / Ctrl+R：吞掉按键但不重载
		expect(matchWindowShortcut(key({ key: "F5", isAutoRepeat: true }), tab)).toEqual({ action: "swallow" });
		// Ctrl+Shift+R / Ctrl+Alt+R 不管（留给页面 / 菜单）
		expect(matchWindowShortcut(key({ key: "r", control: true, shift: true }), tab)).toBeNull();
		expect(matchWindowShortcut(key({ key: "r", control: true, alt: true }), tab)).toBeNull();
	});

	it("缩放：Ctrl+= 与 Ctrl++ 都是放大（美式键盘主行是 =，+ 才是 Shift+=）", () => {
		expect(matchWindowShortcut(key({ key: "=", control: true }), tab)).toEqual({ action: "zoom", delta: 0.5 });
		expect(matchWindowShortcut(key({ key: "+", control: true, shift: true }), tab)).toEqual({
			action: "zoom",
			delta: 0.5,
		});
		expect(matchWindowShortcut(key({ key: "-", control: true }), tab)).toEqual({ action: "zoom", delta: -0.5 });
		expect(matchWindowShortcut(key({ key: "_", control: true, shift: true }), tab)).toEqual({
			action: "zoom",
			delta: -0.5,
		});
		expect(matchWindowShortcut(key({ key: "0", control: true }), tab)).toEqual({ action: "zoom", delta: 0 });
		// Ctrl+Shift+0 不是复原（留给页面）
		expect(matchWindowShortcut(key({ key: "0", control: true, shift: true }), tab)).toBeNull();
	});

	it("Agent 视图是应用本体：缩放键改「全局字号」而不是页面缩放（#1100）", () => {
		expect(matchWindowShortcut(key({ key: "=", meta: true }), agent)).toEqual({ action: "ui-scale", step: 1 });
		expect(matchWindowShortcut(key({ key: "+", control: true, shift: true }), agent)).toEqual({
			action: "ui-scale",
			step: 1,
		});
		expect(matchWindowShortcut(key({ key: "-", control: true }), agent)).toEqual({ action: "ui-scale", step: -1 });
		expect(matchWindowShortcut(key({ key: "0", control: true }), agent)).toEqual({ action: "ui-scale", step: 0 });
	});

	it("壳窗框不缩放：只吞键，不让 Chromium 的菜单加速键反手缩小窗框", () => {
		expect(matchWindowShortcut(key({ key: "=", control: true }), shell)).toEqual({ action: "swallow" });
		expect(matchWindowShortcut(key({ key: "-", control: true }), shell)).toEqual({ action: "swallow" });
		expect(matchWindowShortcut(key({ key: "0", control: true }), shell)).toEqual({ action: "swallow" });
		// 刷新照旧（壳页面的 Ctrl+R 刷当前标签）
		expect(matchWindowShortcut(key({ key: "r", control: true }), shell)).toEqual({ action: "reload" });
	});

	it("视图动作：地址栏 / 新标签 / 关标签（Agent 视图的 Ctrl+W 留给内核界面）", () => {
		expect(matchWindowShortcut(key({ key: "l", control: true }), tab)).toEqual({ action: "focus-address" });
		expect(matchWindowShortcut(key({ key: "k", control: true }), tab)).toEqual({ action: "focus-address" });
		expect(matchWindowShortcut(key({ key: "t", control: true }), tab)).toEqual({ action: "new-tab" });
		expect(matchWindowShortcut(key({ key: "t", control: true, shift: true }), shell)).toEqual({ action: "new-tab" });
		expect(matchWindowShortcut(key({ key: "w", control: true }), shell)).toEqual({ action: "close-tab" });
		expect(
			matchWindowShortcut(key({ key: "w", control: true }), { agentView: false, shellView: false, mode: "split" }),
		).toEqual({ action: "close-tab" });
		// Agent 视图里 Ctrl+W 属于内核界面（关对话/关标签由它决定）
		expect(matchWindowShortcut(key({ key: "w", control: true }), agent)).toBeNull();
		expect(
			matchWindowShortcut(key({ key: "w", control: true }), { agentView: true, shellView: false, mode: "split" }),
		).toBeNull();
	});

	it("模式切换 Ctrl+Shift+1/2/3", () => {
		expect(matchWindowShortcut(key({ key: "1", control: true, shift: true }), tab)).toEqual({
			action: "mode",
			mode: "browser",
		});
		expect(matchWindowShortcut(key({ key: "2", control: true, shift: true }), tab)).toEqual({
			action: "mode",
			mode: "agent",
		});
		expect(matchWindowShortcut(key({ key: "3", meta: true, shift: true }), tab)).toEqual({
			action: "mode",
			mode: "split",
		});
		expect(matchWindowShortcut(key({ key: "1", control: true }), tab)).toBeNull();
	});

	it("不接管：无修饰键、keyUp、以及留给 forwardAgentShortcut 的键", () => {
		expect(matchWindowShortcut(key({ key: "a" }), tab)).toBeNull();
		expect(matchWindowShortcut(key({ type: "keyUp", key: "F5" }), tab)).toBeNull();
		// Ctrl+J / Ctrl+PageUp 等由 forwardAgentShortcut 转给内核界面，判定层不该抢
		expect(matchWindowShortcut(key({ key: "j", control: true }), agent)).toBeNull();
		expect(matchWindowShortcut(key({ key: "PageUp", control: true }), agent)).toBeNull();
	});
});

describe("缩放档位", () => {
	it("夹在 -2 ~ 6 之间并对齐两位小数（连续加减不产生浮点脏值）", () => {
		expect(clampZoomLevel(0.1 + 0.2)).toBe(0.3);
		expect(clampZoomLevel(ZOOM_LEVEL_MIN - 3)).toBe(ZOOM_LEVEL_MIN);
		expect(clampZoomLevel(ZOOM_LEVEL_MAX + 3)).toBe(ZOOM_LEVEL_MAX);
		// 1.2^-2 ≈ 0.69x、1.2^6 ≈ 2.99x —— 注释里的量级要跟常量对得上
		expect(1.2 ** ZOOM_LEVEL_MIN).toBeGreaterThan(0.68);
		expect(1.2 ** ZOOM_LEVEL_MAX).toBeLessThan(3.01);
	});
});

// @vitest-environment jsdom
/**
 * 全局字号缩放的**值模型 + 快捷键**单测（`web/src/ui-scale.ts`）。
 *
 * 值模型是跨端唯一事实源：Web 写 CSS 令牌、桌面壳按同一份值缩放整窗（`piDesktop.uiScale`）。
 * 所以这里钉住三件事：夹取范围、档位梯子（Ctrl+=/- 只走梯子）、以及「自带缩放的视图让路」——
 * 最后一条最容易被忘掉：画布 Ctrl+0 是适应视图，抢过来就会既复位字号又复位视图。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "pi-web-ui:ui-scale";

async function loadModule() {
	vi.resetModules();
	return import("../../web/src/ui-scale.js");
}

function press(key: string, over: Partial<KeyboardEventInit> = {}) {
	return new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true, ...over });
}

beforeEach(() => {
	localStorage.clear();
	document.documentElement.removeAttribute("data-ui-scale");
	document.documentElement.style.removeProperty("--ui-scale");
	delete (window as unknown as { piDesktop?: unknown }).piDesktop;
});

describe("ui-scale 值模型", () => {
	it("夹取 75%–200% 并保留两位小数；坏值回默认", async () => {
		const m = await loadModule();
		expect(m.normalizeUiScale(1.25)).toBe(1.25);
		expect(m.normalizeUiScale("1.5")).toBe(1.5);
		expect(m.normalizeUiScale(0.1)).toBe(m.UI_SCALE_MIN);
		expect(m.normalizeUiScale(9)).toBe(m.UI_SCALE_MAX);
		expect(m.normalizeUiScale(undefined)).toBe(1);
		expect(m.normalizeUiScale(Number.NaN)).toBe(1);
		expect(m.normalizeUiScale(1.23456)).toBe(1.23);
	});

	it("落盘后 Web 端写 --ui-scale 与 data-ui-scale", async () => {
		const m = await loadModule();
		m.saveUiScale(1.25);
		expect(localStorage.getItem(KEY)).toBe("1.25");
		expect(document.documentElement.style.getPropertyValue("--ui-scale")).toBe("1.25");
		expect(document.documentElement.dataset.uiScale).toBe("1.25");
		m.saveUiScale(5);
		expect(localStorage.getItem(KEY)).toBe("2");
	});

	it("档位梯子：Ctrl+= 逐档、到顶不动、Ctrl+0 回 100%", async () => {
		const m = await loadModule();
		m.saveUiScale(1);
		m.stepUiScale(1);
		expect(localStorage.getItem(KEY)).toBe("1.1");
		m.stepUiScale(1);
		expect(localStorage.getItem(KEY)).toBe("1.25");
		m.stepUiScale(-1);
		expect(localStorage.getItem(KEY)).toBe("1.1");
		m.saveUiScale(m.UI_SCALE_MAX);
		m.stepUiScale(1);
		expect(localStorage.getItem(KEY)).toBe("2");
		m.resetUiScale();
		expect(localStorage.getItem(KEY)).toBe("1");
	});

	it("桌面壳：走壳的整窗缩放，不写 --ui-scale（禁双重放大）", async () => {
		const set = vi.fn(async () => true);
		(window as unknown as { piDesktop: unknown }).piDesktop = { isDesktop: true, uiScale: { set } };
		const m = await loadModule();
		m.saveUiScale(1.5);
		expect(set).toHaveBeenCalledWith(1.5);
		expect(document.documentElement.style.getPropertyValue("--ui-scale")).toBe("");
		expect(document.documentElement.dataset.uiScale).toBe("1.50");
	});

	it("壳比前端旧（没有 uiScale 桥）时退回 CSS 令牌路径", async () => {
		(window as unknown as { piDesktop: unknown }).piDesktop = { isDesktop: true };
		const m = await loadModule();
		m.saveUiScale(1.15);
		expect(document.documentElement.style.getPropertyValue("--ui-scale")).toBe("1.15");
	});
});

describe("ui-scale 快捷键", () => {
	it("Ctrl+= / Ctrl+- / Ctrl+0 生效，无修饰键与 Alt 组合不管", async () => {
		const m = await loadModule();
		const off = m.installUiScaleShortcuts();
		window.dispatchEvent(press("="));
		expect(localStorage.getItem(KEY)).toBe("1.1");
		window.dispatchEvent(press("-"));
		expect(localStorage.getItem(KEY)).toBe("1");
		window.dispatchEvent(press("="));
		window.dispatchEvent(press("0"));
		expect(localStorage.getItem(KEY)).toBe("1");
		window.dispatchEvent(press("=", { ctrlKey: false }));
		expect(localStorage.getItem(KEY)).toBe("1");
		window.dispatchEvent(press("=", { altKey: true }));
		expect(localStorage.getItem(KEY)).toBe("1");
		off();
		window.dispatchEvent(press("="));
		expect(localStorage.getItem(KEY)).toBe("1");
	});

	it("自带缩放的视图（画布）登记后整体让路", async () => {
		const m = await loadModule();
		m.installUiScaleShortcuts();
		const off = m.registerZoomKeyOwner("canvas");
		window.dispatchEvent(press("="));
		window.dispatchEvent(press("0"));
		expect(localStorage.getItem(KEY)).toBeNull();
		off();
		expect(m.hasZoomKeyOwner()).toBe(false);
		window.dispatchEvent(press("="));
		expect(localStorage.getItem(KEY)).toBe("1.1");
	});

	it("壳把档位转过来时改的是同一份值（含 0 = 复位）", async () => {
		const handlers: Array<(step: number) => void> = [];
		(window as unknown as { piDesktop: unknown }).piDesktop = {
			isDesktop: true,
			uiScale: {
				set: async () => true,
				onStep: (cb: (step: number) => void) => {
					handlers.push(cb);
					return () => {};
				},
			},
		};
		const m = await loadModule();
		const off = m.initUiScale();
		expect(handlers).toHaveLength(1);
		handlers[0](1);
		expect(localStorage.getItem(KEY)).toBe("1.1");
		handlers[0](0);
		expect(localStorage.getItem(KEY)).toBe("1");
		off();
	});
});

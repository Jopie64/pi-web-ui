/**
 * 全局字号缩放的**真实浏览器**验证（issue #1100）。
 *
 * 单测只能证明「值写进了 --ui-scale」，证明不了级联真的生效：令牌表在 `@layer base`、
 * 根 font-size 又只管 em/rem，任一处写错都会静默失效（jsdom 不算 CSS 布局）。
 * 这里用真 Chromium 钉三件事：字号真的变大、内容型视图（文件预览）不跟着放大、
 * 完整 App 在 150% 下没有横向溢出。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { createElement } from "react";
import "../../web/src/styles.css";
import { App } from "../../web/src/App.js";
import { resetAppGlobals } from "../../web/src/app-globals.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { initUiScale, resetUiScale, saveUiScale } from "../../web/src/ui-scale.js";
import { makeAssistantMessage, makeUiState, makeUserMessage } from "./golden-snapshots.js";
import { assertNoHorizontalOverflow, setViewport } from "./layout-assertions.js";
import { InMemoryFetchSandbox, InMemoryWsSandbox } from "./snapshot-sandbox.js";

function fontSizeOf(selector: string): number {
	const el = document.querySelector(selector);
	if (!el) throw new Error(`missing ${selector}`);
	return Number.parseFloat(getComputedStyle(el).fontSize);
}

describe("全局字号缩放：CSS 级联", () => {
	beforeEach(() => {
		document.body.innerHTML =
			'<div class="msg-text" id="probe-msg">正文</div>' +
			'<div class="fp-code" id="probe-preview">预览</div>' +
			'<div id="probe-rem" style="font-size: 0.85rem">rem</div>';
	});

	afterEach(() => {
		resetUiScale();
		document.body.innerHTML = "";
	});

	it("--ui-scale 放大界面字号，rem 字号一起跟随", () => {
		const base = fontSizeOf("#probe-msg");
		const remBase = fontSizeOf("#probe-rem");
		saveUiScale(1.5);
		expect(fontSizeOf("#probe-msg")).toBeCloseTo(base * 1.5, 1);
		expect(fontSizeOf("#probe-rem")).toBeCloseTo(remBase * 1.5, 1);
		expect(Number.parseFloat(getComputedStyle(document.documentElement).fontSize)).toBeCloseTo(24, 1);
		saveUiScale(0.8);
		expect(fontSizeOf("#probe-msg")).toBeCloseTo(base * 0.8, 1);
	});

	it("真实按键走同一条链路（main.tsx 装的 initUiScale → 级联）", () => {
		const off = initUiScale();
		const base = fontSizeOf("#probe-msg");
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "=", ctrlKey: true, cancelable: true }));
		expect(fontSizeOf("#probe-msg")).toBeGreaterThan(base);
		expect(document.documentElement.style.getPropertyValue("--ui-scale")).toBe("1.1");
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "0", ctrlKey: true, cancelable: true }));
		expect(fontSizeOf("#probe-msg")).toBeCloseTo(base, 1);
		off();
	});

	it("文件预览（自带缩放的内容视图）不跟着全局倍率放大", () => {
		const before = fontSizeOf("#probe-preview");
		saveUiScale(2);
		expect(fontSizeOf("#probe-preview")).toBe(before);
	});
});

describe("全局字号缩放：完整 App 不溢版", () => {
	let wsSandbox: InMemoryWsSandbox;
	let fetchSandbox: InMemoryFetchSandbox;

	beforeEach(() => {
		wsSandbox = new InMemoryWsSandbox().install();
		fetchSandbox = new InMemoryFetchSandbox().install({
			"/api/plugins": { plugins: [] },
			"/api/themes": { themes: [] },
		});
	});

	afterEach(() => {
		wsSandbox.dispose();
		fetchSandbox.dispose();
		resetAppGlobals();
		resetUiScale();
	});

	it("150% 下正文变大而页面仍无横向溢出", async () => {
		saveUiScale(1.5);
		const { width } = await setViewport("desktop");
		await render(createElement(LanguageProvider, null, createElement(App)));

		await expect.poll(() => wsSandbox.sent.some((m) => m.type === "hello"), { timeout: 5000 }).toBe(true);
		wsSandbox.pushServerMessage({
			type: "ready",
			serverVersion: "0.130.0",
			protocolVersion: 1,
			engine: "pi",
			managed: false,
		} as never);
		await expect.poll(() => wsSandbox.sent.some((m) => m.type === "get_state"), { timeout: 5000 }).toBe(true);
		wsSandbox.pushServerMessage({
			type: "snapshot",
			state: makeUiState({
				messages: [
					makeUserMessage("u-scale-1", "字号缩放验证"),
					makeAssistantMessage("a-scale-1", [{ type: "text", text: "150% 下的正文。" }]),
				],
			}),
		} as never);

		await expect.element(page.getByText("150% 下的正文。")).toBeVisible();
		expect(fontSizeOf(".msg-text")).toBeGreaterThan(14);
		assertNoHorizontalOverflow(width);
	});
});

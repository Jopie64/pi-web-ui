import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { createElement } from "react";
import "../../web/src/styles.css";
import { QuickAskPopover } from "../../web/src/components/QuickAskPopover.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { QUICK_ASK_OPEN_EVENT } from "../../web/src/quick-ask.js";
import type { UiSettingsState } from "../../web/src/types.js";

const settings = {
	quickAskEnabled: true,
	quickAskModel: null,
	quickAskThinking: "off",
	quickAskSystemPrompt: "",
	quickAskExplainPrompt: "解释下: {{input}}",
	quickAskTranslateEnabled: true,
	quickAskTranslateTarget: "auto",
	quickAskTranslateStyle: "natural",
	quickAskTranslatePrompt: "将以下文字翻译成{{targetLanguage}}，只输出译文。\n{{input}}",
	quickAskReferenceMenus: true,
	quickAskConversationScope: "recent",
	quickAskFolderScope: "listing",
	subagentModels: [],
} as unknown as UiSettingsState;

describe("QuickAskPopover 真实浏览器选区与追问（迁移自 quick-ask-popover-selection）", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("气泡展示选中原文而非提示词模板，且追问后仍保留同一段原文", async () => {
		const pending = new Promise<Response>(() => {});
		const fetchMock = vi.fn(() => pending);
		vi.stubGlobal("fetch", fetchMock);

		await page.viewport(1024, 768);
		await render(
			createElement(
				LanguageProvider,
				null,
				createElement(QuickAskPopover, { settings, fallbackModel: "test/model", clientId: "test-client" } as never),
			),
		);

		window.dispatchEvent(
			new CustomEvent(QUICK_ASK_OPEN_EVENT, {
				detail: { selection: "console.log(value)", action: "explain" },
			}),
		);

		await expect.element(page.getByText("console.log(value)")).toBeVisible();
		expect(document.querySelector(".quick-ask-user")?.textContent).not.toContain("解释下:");

		const askBtn = document.querySelector<HTMLButtonElement>(".quick-ask-ask")!;
		askBtn.click();

		const textarea = page.getByRole("textbox");
		await expect.element(textarea).toBeVisible();
		await userEvent.fill(textarea, "为什么？");
		(await textarea.element()).closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

		expect(document.querySelectorAll(".quick-ask-selection")).toHaveLength(1);
		expect(document.querySelector(".quick-ask-selection")?.textContent).toBe("console.log(value)");
	});

	it("请求失败时渲染可读网络错误提示", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new TypeError("Failed to fetch");
			}),
		);

		await page.viewport(1024, 768);
		await render(
			createElement(
				LanguageProvider,
				null,
				createElement(QuickAskPopover, { settings, fallbackModel: "test/model", clientId: "test-client" } as never),
			),
		);

		window.dispatchEvent(
			new CustomEvent(QUICK_ASK_OPEN_EVENT, {
				detail: { selection: "test selection", action: "translate" },
			}),
		);

		await expect.element(page.getByText(/Failed to fetch|网络/)).toBeVisible();
	});
});

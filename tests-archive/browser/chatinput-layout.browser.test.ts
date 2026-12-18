import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { createElement } from "react";
import "../../web/src/styles.css";
import { ChatInput } from "../../web/src/components/ChatInput.js";
import { TemplateProvider } from "../../web/src/components/PromptTemplates.js";
import { resetAppGlobals, setAppGlobals, setAppSend } from "../../web/src/app-globals.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { InMemoryWsSandbox } from "./snapshot-sandbox.js";
import { saveRecapSettings } from "../../web/src/recap.js";

function renderChatInput(onSend: (msg: unknown) => void, options: { recap?: boolean } = {}) {
	setAppGlobals({ ready: true });
	setAppSend((m) => {
		onSend(m);
		return true;
	});

	return render(
		createElement(
			LanguageProvider,
			null,
			createElement(TemplateProvider, {
				currentModelId: null,
				children: createElement(ChatInput, {
					sessionId: "browser-sess-1",
					streaming: false,
					messages: [],
					slashCommands: [],
					modelState: null,
					models: [],
					modelsLoading: false,
					defaultModel: null,
					attachments: [],
					onRemoveAttachment: () => {},
					onAddImageFiles: () => {},
					onAddLocalFiles: () => {},
					onNotice: () => {},
					onSent: () => {},
					onManageModels: () => {},
					providerKeys: {},
					quickPhrases: [],
					quickPhrasesEnabled: false,
					recapContext: options.recap ? { conversationId: "conv-recap", clientId: "client-1", revision: 3 } : undefined,
				}),
			}),
		),
	);
}

describe("ChatInput 真实浏览器布局与沙盒原型", () => {
	let sandbox: InMemoryWsSandbox;

	beforeEach(() => {
		sandbox = new InMemoryWsSandbox().install();
	});

	afterEach(() => {
		sandbox.dispose();
		resetAppGlobals();
	});

	it("桌面视口 (1280x900) 下渲染真实几何尺寸、无横向溢出且可正常发送", async () => {
		await page.viewport(1280, 900);
		const sent: unknown[] = [];
		await renderChatInput((m) => sent.push(m));

		const textarea = page.getByRole("textbox");
		await expect.element(textarea).toBeVisible();

		const el = await textarea.element();
		const rect = el.getBoundingClientRect();
		// 真实 Chromium 排版校验：jsdom 下这里恒为 0，浏览器模式下有真实宽高
		expect(rect.width).toBeGreaterThan(200);
		expect(rect.height).toBeGreaterThan(16);
		expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(document.documentElement.clientWidth);

		await userEvent.fill(textarea, "hello browser mode");
		await userEvent.keyboard("{Enter}");
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ type: "prompt", text: "hello browser mode" });
	});

	it("手机视口 (390x844) 下不发生横向溢出且输入框仍在视口内", async () => {
		await page.viewport(390, 844);
		await renderChatInput(() => {});

		const textarea = page.getByRole("textbox");
		await expect.element(textarea).toBeVisible();

		const el = await textarea.element();
		const rect = el.getBoundingClientRect();
		expect(rect.width).toBeGreaterThan(150);
		expect(rect.right).toBeLessThanOrEqual(390);
		expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
	});

	it("recap 行计入 --quick-row-h：开关一开，输入区上方的带子跟着长高", async () => {
		await page.viewport(1280, 900);
		localStorage.clear();
		saveRecapSettings({ enabled: true, model: "openai/gpt-5" });
		await renderChatInput(() => {}, { recap: true });

		await vi.waitFor(() => {
			const raw = getComputedStyle(document.documentElement).getPropertyValue("--quick-row-h");
			expect(Number.parseFloat(raw)).toBeGreaterThan(20);
		});
		expect(document.querySelector(".recapbar")).not.toBeNull();
		localStorage.clear();
	});

	it("内存 WS 快照沙盒在真实浏览器中可收发协议消息", async () => {
		const received: unknown[] = [];
		const ws = new WebSocket("ws://127.0.0.1:8999/ws");
		await new Promise<void>((resolve) => {
			ws.addEventListener("open", () => resolve());
		});
		ws.addEventListener("message", (ev) => {
			received.push(JSON.parse(String(ev.data)));
		});

		ws.send(JSON.stringify({ type: "get_state" }));
		expect(sandbox.sent).toEqual([{ type: "get_state" }]);

		sandbox.pushServerMessage({ type: "pong" } as never);
		expect(received).toEqual([{ type: "pong" }]);
	});
});

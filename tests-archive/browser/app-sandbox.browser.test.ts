import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { createElement } from "react";
import "../../web/src/styles.css";
import { App } from "../../web/src/App.js";
import { resetAppGlobals } from "../../web/src/app-globals.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { makeAssistantMessage, makeUiState, makeUserMessage } from "./golden-snapshots.js";
import { assertNoHorizontalOverflow, setViewport } from "./layout-assertions.js";
import { InMemoryFetchSandbox, InMemoryWsSandbox } from "./snapshot-sandbox.js";

describe("完整 App 无后端快照沙盒（MSW-lite + InMemoryWS）", () => {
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
	});

	it("零后端进程下渲染完整 App、完成 hello/snapshot 握手并双向收发 prompt", async () => {
		const { width } = await setViewport("desktop");
		await render(createElement(LanguageProvider, null, createElement(App)));

		// 1. 等待 App 建立 WS 连接并发出 hello
		await expect.poll(() => wsSandbox.sent.some((m) => m.type === "hello"), { timeout: 5000 }).toBe(true);

		// 2. 服务端回复 ready，触发 App 发出 get_state
		wsSandbox.pushServerMessage({
			type: "ready",
			serverVersion: "0.129.0",
			protocolVersion: 1,
			engine: "pi",
			managed: false,
		} as never);

		await expect.poll(() => wsSandbox.sent.some((m) => m.type === "get_state"), { timeout: 5000 }).toBe(true);

		// 3. 推送完整 snapshot 快照（含历史消息与模型状态）
		wsSandbox.pushServerMessage({
			type: "snapshot",
			state: makeUiState({
				messages: [
					makeUserMessage("u-app-1", "沙盒握手"),
					makeAssistantMessage("a-app-1", [{ type: "text", text: "来自无后端沙盒的完整 App 快照。" }]),
				],
			}),
		} as never);

		await expect.element(page.getByText(/来自无后端沙盒的完整 App 快照/)).toBeVisible();
		await expect.element(page.getByText("Mock Model")).toBeVisible();
		assertNoHorizontalOverflow(width);

		// 4. 在真实输入框发送一条消息，验证完整 App -> useChat -> WS 上行链路
		const textarea = page.getByRole("textbox");
		await expect.element(textarea).toBeEnabled();
		await userEvent.fill(textarea, "无后端发送测试");
		await userEvent.keyboard("{Enter}");

		await expect
			.poll(
				() => wsSandbox.sent.some((m) => m.type === "prompt" && (m as { text?: string }).text === "无后端发送测试"),
				{ timeout: 5000 },
			)
			.toBe(true);
	});

	it("断网闪断后自动重连并携带 rev 续传快照", async () => {
		await setViewport("desktop");
		await render(createElement(LanguageProvider, null, createElement(App)));

		await expect.poll(() => wsSandbox.sent.some((m) => m.type === "hello"), { timeout: 5000 }).toBe(true);
		wsSandbox.pushServerMessage({
			type: "ready",
			serverVersion: "0.129.0",
			protocolVersion: 1,
			engine: "pi",
			managed: false,
		} as never);
		await expect.poll(() => wsSandbox.sent.some((m) => m.type === "get_state"), { timeout: 5000 }).toBe(true);

		wsSandbox.pushServerMessage({
			type: "snapshot",
			state: makeUiState({
				rev: 7,
				messages: [makeAssistantMessage("a-rev-1", [{ type: "text", text: "断线前消息。" }])],
			}),
		} as never);
		await expect.element(page.getByText("断线前消息。")).toBeVisible();

		// 模拟网络闪断，清空 sent 记录后等待自动重连
		wsSandbox.sent.length = 0;
		wsSandbox.simulateClose(1006, "network_drop");

		await expect.poll(() => wsSandbox.sent.some((m) => m.type === "hello"), { timeout: 5000 }).toBe(true);
		wsSandbox.pushServerMessage({
			type: "ready",
			serverVersion: "0.129.0",
			protocolVersion: 1,
			engine: "pi",
			managed: false,
		} as never);

		// 验证重连后的 get_state 带上了上次的 rev=7
		await expect
			.poll(() => wsSandbox.sent.some((m) => m.type === "get_state" && (m as { rev?: number }).rev === 7), {
				timeout: 5000,
			})
			.toBe(true);

		wsSandbox.pushServerMessage({
			type: "snapshot",
			state: makeUiState({
				rev: 8,
				messages: [makeAssistantMessage("a-rev-2", [{ type: "text", text: "重连续传完成。" }])],
			}),
		} as never);
		await expect.element(page.getByText("重连续传完成。")).toBeVisible();
	});

	it("支持流式状态切换（停止按钮）与服务端 notice 通知渲染", async () => {
		await setViewport("desktop");
		await render(createElement(LanguageProvider, null, createElement(App)));

		await expect.poll(() => wsSandbox.sent.some((m) => m.type === "hello"), { timeout: 5000 }).toBe(true);
		wsSandbox.pushServerMessage({
			type: "ready",
			serverVersion: "0.129.0",
			protocolVersion: 1,
			engine: "pi",
			managed: false,
		} as never);
		await expect.poll(() => wsSandbox.sent.some((m) => m.type === "get_state"), { timeout: 5000 }).toBe(true);

		wsSandbox.pushServerMessage({
			type: "snapshot",
			state: makeUiState({
				isStreaming: true,
				streamingMessage: makeAssistantMessage("a-stream", [{ type: "text", text: "沙盒流式生成中..." }]),
			}),
		} as never);

		await expect.element(page.getByText("沙盒流式生成中...")).toBeVisible();
		await expect.element(page.getByRole("button", { name: /停止/ })).toBeVisible();

		wsSandbox.pushServerMessage({
			type: "notice",
			level: "warning",
			text: "沙盒告警通知",
		} as never);
		await expect.element(page.getByText("沙盒告警通知")).toBeVisible();
	});
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { createElement } from "react";
import "../../web/src/styles.css";
import { LanguageProvider } from "../../web/src/i18n.js";

const requestJson = vi.fn<(path: string, init: unknown) => Promise<unknown>>(async () => ({
	text: "做 recap 定了方案 B",
	segments: { goal: "做 recap", now: "定了方案 B", next: "落地接口" },
	model: "openai/gpt-5",
	key: "/tmp/conv.json",
}));
vi.mock("../../web/src/api-client", () => ({
	requestJson: (path: string, init: unknown) => requestJson(path, init),
}));

/**
 * recap 行的真实浏览器验收：自动生成 → 折叠一行 → 展开三段 → 手动刷新。
 * 触发/缓存的纯逻辑在 tests/unit/recap.test.ts，这里只验证「看得见的行为」。
 */
describe("会话 recap 行", () => {
	let cleanup: (() => Promise<void> | void) | null = null;

	beforeEach(async () => {
		localStorage.clear();
		requestJson.mockClear();
		const { saveRecapSettings } = await import("../../web/src/recap.js");
		saveRecapSettings({ enabled: true, model: "openai/gpt-5", expanded: false });
	});

	afterEach(async () => {
		await cleanup?.();
		cleanup = null;
	});

	async function mount(conversationId: string, props: { revision?: number; streaming?: boolean } = {}) {
		const { RecapBar } = await import("../../web/src/components/RecapBar.js");
		const mounted = await render(
			createElement(LanguageProvider, {
				children: createElement(RecapBar, {
					context: { conversationId, clientId: "client-1", revision: props.revision ?? 3 },
					streaming: props.streaming ?? false,
				}),
			}),
		);
		cleanup = () => mounted.unmount();
		return mounted;
	}

	it("挂载即生成一行，点开后显示目标 / 现在 / 下一步", async () => {
		await mount("conv-a");
		await expect.element(page.getByText("做 recap", { exact: true })).toBeVisible();
		expect(requestJson.mock.calls[0]?.[1]).toMatchObject({
			body: { conversationId: "conv-a", clientId: "client-1", model: "openai/gpt-5" },
		});

		await userEvent.click(page.getByRole("button", { name: /做 recap/ }));
		await expect.element(page.getByText("落地接口", { exact: true })).toBeVisible();
		await expect.element(page.getByText("定了方案 B", { exact: true })).toBeVisible();
	});

	it("手动刷新再请求一次；回答中刷新被禁用", async () => {
		await mount("conv-b");
		await expect.element(page.getByText("做 recap", { exact: true })).toBeVisible();
		const before = requestJson.mock.calls.length;
		await userEvent.click(page.getByRole("button", { name: "重新生成" }));
		await vi.waitFor(() => expect(requestJson.mock.calls.length).toBe(before + 1));

		await cleanup?.();
		await mount("conv-c", { streaming: true });
		await expect.element(page.getByRole("button", { name: "重新生成" })).toBeDisabled();
	});
});

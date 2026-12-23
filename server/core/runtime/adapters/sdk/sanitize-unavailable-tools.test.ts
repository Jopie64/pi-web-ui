import { describe, expect, it } from "vitest";
import { sanitizeUnavailableToolCalls } from "./sanitize-unavailable-tools.js";

describe("sanitizeUnavailableToolCalls", () => {
	it("全部 toolCall 均在活跃工具集内时原样返回 undefined（零开销）", () => {
		const messages = [
			{ role: "user", content: [{ type: "text", text: "hi" }] },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }],
				stopReason: "toolUse",
			},
			{ role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "ok" }] },
		];
		expect(sanitizeUnavailableToolCalls(messages, ["read", "bash"])).toBeUndefined();
	});

	it("仅有未授权工具调用时折叠为纯文本、移除对应 toolResult 并补 user 续跑提示", () => {
		const messages = [
			{ role: "user", content: [{ type: "text", text: "帮我跑个命令" }] },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }],
				stopReason: "toolUse",
			},
			{
				role: "toolResult",
				toolCallId: "c1",
				toolName: "bash",
				content: [{ type: "text", text: "Tool bash not found" }],
				isError: true,
			},
		];

		const out = sanitizeUnavailableToolCalls(messages, []);
		expect(out).toBeDefined();
		expect(out).toHaveLength(3);
		expect(out![1]).toMatchObject({
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "[Skipped unavailable tool call: bash]" }],
		});
		expect(out![2]).toMatchObject({
			role: "user",
		});
		expect(JSON.stringify(out![2])).toContain("bash");
	});

	it("同一轮混合可用与不可用工具时只移除不可用项，保留可用 toolCall 与 toolResult 配对", () => {
		const messages = [
			{ role: "user", content: [{ type: "text", text: "读文件并执行" }] },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "好的" },
					{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.txt" } },
					{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "ls" } },
				],
				stopReason: "toolUse",
			},
			{ role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "hello" }] },
			{
				role: "toolResult",
				toolCallId: "c2",
				toolName: "bash",
				content: [{ type: "text", text: "Tool bash not found" }],
				isError: true,
			},
		];

		const out = sanitizeUnavailableToolCalls(messages, ["read"]);
		expect(out).toBeDefined();
		expect(out).toHaveLength(3);
		expect(out![1]).toMatchObject({
			role: "assistant",
			stopReason: "toolUse",
			content: [
				{ type: "text", text: "好的" },
				{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.txt" } },
			],
		});
		expect(out![2]).toMatchObject({ role: "toolResult", toolCallId: "c1" });
	});
});

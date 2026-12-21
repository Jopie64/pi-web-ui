import { describe, expect, it } from "vitest";
import { flushAssistantStretch } from "./turn-messages.js";

function turn(over: Record<string, unknown> = {}) {
	return {
		conv: { messages: [] as unknown[] },
		streamingMessage: {
			id: "a-1",
			role: "assistant",
			content: [
				{ type: "text", text: "答案" },
				{ type: "thinking", thinking: "   " },
			],
			timestamp: 1,
		},
		streamingText: "答案",
		streamingThinking: "思考",
		streamingBlockRaw: "raw",
		markerText: "",
		pendingToolResults: [{ id: "t-1" }],
		stretchStartId: undefined as string | undefined,
		...over,
	};
}

describe("flushAssistantStretch", () => {
	it("推进流式段：去标记、滤掉空思考块、落工具结果并清零累加器", () => {
		const t = turn();
		flushAssistantStretch(t as never);
		expect(t.conv.messages).toHaveLength(2);
		expect((t.conv.messages[0] as { content: unknown[] }).content).toEqual([{ type: "text", text: "答案" }]);
		expect(t.streamingMessage).toBeNull();
		expect(t.pendingToolResults).toEqual([]);
		expect(t.streamingText).toBe("");
		expect(t.streamingThinking).toBe("");
		expect(t.streamingBlockRaw).toBe("");
		expect(t.stretchStartId).toBe("a-1");
		expect(t.markerText).toBe("答案");
	});

	it("空内容不推进转录，避免空气泡", () => {
		const t = turn({
			streamingMessage: { id: "a-2", role: "assistant", content: [], timestamp: 1 },
			streamingText: "",
			pendingToolResults: [],
		});
		flushAssistantStretch(t as never);
		expect(t.conv.messages).toHaveLength(0);
	});

	it("已存在的 stretchStartId 不被覆盖", () => {
		const t = turn({ stretchStartId: "a-0" });
		flushAssistantStretch(t as never);
		expect(t.stretchStartId).toBe("a-0");
	});
});

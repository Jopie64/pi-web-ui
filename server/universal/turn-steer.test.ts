import { describe, expect, it, vi } from "vitest";
import { steerActiveTurn } from "./turn-steer.js";

function setup(over: Record<string, unknown> = {}) {
	const conv: Record<string, unknown> = { id: "conv-1", messages: [], updatedAt: 0, isEphemeral: true };
	const turn = {
		conv,
		cwd: "/w",
		driver: {
			steer: vi.fn(async () => "injected"),
			maxInlineImageBytes: 0,
			steerPreempts: false,
			pendingToolCalls: 0,
		},
		streamingMessage: { id: "a-old" },
		steeringInFlight: false,
	};
	const host = {
		clientId: "c1",
		dataDir: "/d",
		activeTurns: new Map([["conv-1", turn]]),
		collectSkills: async () => [],
		currentModel: () => "test/model",
		store: { saveConversation: vi.fn(async () => {}) },
		clearDraft: vi.fn(),
		flushAssistantStretch: vi.fn(),
		emitConversations: vi.fn(),
		flushSnapshot: vi.fn(),
		...over,
	};
	return { host, turn, conv };
}

describe("steerActiveTurn", () => {
	it("注入成功：用户消息落账、开新流式段、清草稿", async () => {
		const { host, turn, conv } = setup();
		const ok = await steerActiveTurn(host as never, turn as never, "继续", undefined);
		expect(ok).toBe(true);
		const messages = conv.messages as Array<{ role: string; content: unknown }>;
		expect(messages[0]).toMatchObject({ role: "user", content: [{ type: "text", text: "继续" }] });
		expect((turn.streamingMessage as { id: string }).id).not.toBe("a-old");
		expect(host.clearDraft).toHaveBeenCalledWith("conv-1");
		expect(turn.steeringInFlight).toBe(false);
	});

	it("引擎不支持注入：返回 false 并立刻出一帧", async () => {
		const { host, turn } = setup();
		turn.driver.steer.mockResolvedValueOnce("unsupported");
		expect(await steerActiveTurn(host as never, turn as never, "x", undefined)).toBe(false);
		expect(host.flushSnapshot).toHaveBeenCalled();
	});

	it("注入回来时回合已收口：内容落账但不再开新的流式段", async () => {
		const { host, turn, conv } = setup();
		turn.driver.steer.mockImplementationOnce(async () => {
			host.activeTurns.clear();
			return "injected";
		});
		expect(await steerActiveTurn(host as never, turn as never, "x", undefined)).toBe(true);
		expect((conv.messages as unknown[]).length).toBe(1);
		expect(turn.streamingMessage).toEqual({ id: "a-old" });
	});
});

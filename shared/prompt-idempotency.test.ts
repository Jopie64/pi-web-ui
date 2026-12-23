import { describe, expect, it } from "vitest";
import { PromptIdempotencyGate } from "./prompt-idempotency.js";

describe("PromptIdempotencyGate", () => {
	it("首次认领返回 true，相同 (conversationId, clientId) 重复认领返回 false", () => {
		const gate = new PromptIdempotencyGate();
		expect(gate.claim("conv-1", "cli-1")).toBe(true);
		expect(gate.claim("conv-1", "cli-1")).toBe(false);
		expect(gate.claim("conv-2", "cli-1")).toBe(true);
	});

	it("未提供 clientId 时总是放行", () => {
		const gate = new PromptIdempotencyGate();
		expect(gate.claim("conv-1", undefined)).toBe(true);
		expect(gate.claim("conv-1", undefined)).toBe(true);
	});

	it("release 后可再次认领（用于压缩期留队重投）", () => {
		const gate = new PromptIdempotencyGate();
		expect(gate.claim("conv-1", "cli-1")).toBe(true);
		expect(gate.claim("conv-1", "cli-1")).toBe(false);
		gate.release("conv-1", "cli-1");
		expect(gate.claim("conv-1", "cli-1")).toBe(true);
	});

	it("超出每对话容量上限时淘汰最早记录", () => {
		const gate = new PromptIdempotencyGate(2);
		expect(gate.claim("conv-1", "c1")).toBe(true);
		expect(gate.claim("conv-1", "c2")).toBe(true);
		expect(gate.claim("conv-1", "c3")).toBe(true);
		expect(gate.claim("conv-1", "c1")).toBe(true);
	});
});

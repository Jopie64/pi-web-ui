import { describe, expect, it } from "vitest";
import type { UiMessage } from "../../shared/protocol.js";
import {
	planAfterFailedInject,
	planIngest,
	planModelFallback,
	planTurnOpen,
	type ActiveUniversalTurn,
} from "./turn-plan.js";

function activeTurn(over: Record<string, unknown> = {}): ActiveUniversalTurn {
	return {
		driver: { steerPreempts: false, getEngineCapabilities: () => ({ steer: true }) },
		pendingToolCalls: 0,
		steeringQueue: [],
		followUpQueue: [],
		steeringInFlight: false,
		...over,
	} as unknown as ActiveUniversalTurn;
}

function userMessage(text: string): UiMessage {
	return { id: `u-${text}`, role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

describe("planTurnOpen", () => {
	it("只读视角最先挡，哪怕同时有在跑回合与中止标记", () => {
		expect(
			planTurnOpen({
				subagentReadOnly: true,
				switchingProject: true,
				disposed: true,
				abortRequested: true,
				activeTurn: activeTurn(),
			}),
		).toEqual({ kind: "read-only" });
	});

	it("切换项目 / 已销毁 / 中止中直接停，不再投递", () => {
		for (const guard of ["switchingProject", "disposed", "abortRequested"] as const) {
			expect(
				planTurnOpen({
					subagentReadOnly: false,
					switchingProject: false,
					disposed: false,
					abortRequested: false,
					[guard]: true,
					activeTurn: activeTurn(),
				}),
			).toEqual({ kind: "stop" });
		}
	});

	it("显式排队直接进跟随队列，不问投递策略", () => {
		expect(
			planTurnOpen({
				subagentReadOnly: false,
				switchingProject: false,
				disposed: false,
				abortRequested: false,
				activeTurn: activeTurn({ pendingToolCalls: 3 }),
				queueRequested: true,
			}),
		).toEqual({ kind: "queue-follow-up" });
	});

	it("注入失败后的重判不再尝试注入", () => {
		expect(planAfterFailedInject(activeTurn(), false)).toBe("abort-resend");
		expect(planAfterFailedInject(activeTurn({ pendingToolCalls: 1 }), false)).toBe("enqueue-steer");
	});

	it("在跑回合且未排队时给出投递结论（可注入 → inject）", () => {
		expect(
			planTurnOpen({
				subagentReadOnly: false,
				switchingProject: false,
				disposed: false,
				abortRequested: false,
				activeTurn: activeTurn(),
			}),
		).toEqual({ kind: "deliver", delivery: "inject" });
	});

	it("没有在跑回合才开新一轮", () => {
		expect(
			planTurnOpen({ subagentReadOnly: false, switchingProject: false, disposed: false, abortRequested: false }),
		).toEqual({ kind: "proceed" });
	});
});

describe("planIngest", () => {
	const base = {
		text: "  修复   登录页  ",
		messages: [] as UiMessage[],
		isDefaultTitle: true,
		isEphemeral: false,
		hasDriverSessionId: false,
		pendingContextRebuild: false,
		rebuiltContext: "",
		attachmentCount: 0,
	};

	it("首条消息且标题默认：取压缩空白后的标题并刷新侧栏", () => {
		const plan = planIngest(base);
		expect(plan.title).toBe("修复 登录页");
		expect(plan.refreshSessions).toBe(true);
	});

	it("标题过长截到 30 字加省略号", () => {
		const plan = planIngest({ ...base, text: "长".repeat(40) });
		expect(plan.title).toBe(`${"长".repeat(30)}…`);
	});

	it("已有 user 消息或标题非默认：不改标题", () => {
		expect(planIngest({ ...base, messages: [userMessage("早")] }).title).toBeNull();
		expect(planIngest({ ...base, isDefaultTitle: false }).title).toBeNull();
		expect(planIngest({ ...base, text: "   " }).title).toBeNull();
	});

	it("无引擎会话且待重建：按转录重建上下文并消费标记", () => {
		const messages = [userMessage("上一轮")];
		const plan = planIngest({ ...base, messages, pendingContextRebuild: true });
		expect(plan.rebuiltContext).toContain("[user] 上一轮");
		expect(plan.clearPendingContextRebuild).toBe(true);
	});

	it("已有引擎会话或调用方给了上下文：不按转录重算", () => {
		const messages = [userMessage("上一轮")];
		expect(
			planIngest({ ...base, messages, pendingContextRebuild: true, hasDriverSessionId: true }).rebuiltContext,
		).toBe("");
		expect(
			planIngest({ ...base, messages, pendingContextRebuild: true, rebuiltContext: "给定上下文" }).rebuiltContext,
		).toBe("给定上下文");
	});

	it("模型兼容回退：只在模型表非空且当前模型不兼容时切到候选", () => {
		const base = { currentModel: "m1", hasModels: true, isCompatible: false, fallback: "default" };
		expect(planModelFallback(base)).toEqual({ switchTo: "default" });
		expect(planModelFallback({ ...base, isCompatible: true })).toEqual({ switchTo: null });
		expect(planModelFallback({ ...base, hasModels: false })).toEqual({ switchTo: null });
		expect(planModelFallback({ ...base, fallback: undefined })).toEqual({ switchTo: null });
		expect(planModelFallback({ ...base, fallback: "m1" })).toEqual({ switchTo: null });
	});

	it("附件、落盘、草稿与广播：有附件才追加卡片，临时对话不落盘", () => {
		expect(planIngest({ ...base, attachmentCount: 2 }).appendAttachmentCards).toBe(true);
		expect(planIngest(base).appendAttachmentCards).toBe(false);
		const plan = planIngest({ ...base, isEphemeral: true });
		expect(plan.saveConversation).toBe(false);
		expect(plan.clearDraft).toBe(true);
		expect(plan.emitConversations).toBe(true);
		expect(planIngest(base).saveConversation).toBe(true);
	});
});

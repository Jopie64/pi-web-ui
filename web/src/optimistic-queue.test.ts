import { describe, expect, it } from "vitest";
import type { UiState } from "./types";
import {
	createOptimisticQueueTracker,
	markOptimisticPromptEchoQueued,
	OPTIMISTIC_ECHO_QUEUED_TTL_MS,
	OPTIMISTIC_ECHO_TTL_MS,
	reconcileOptimisticPromptEchoes,
	reconcileOptimisticQueue,
	recordOptimisticPromptEcho,
	recordOptimisticQueueAdd,
	recordOptimisticQueueRemove,
} from "./optimistic-queue";

function makeState(overrides?: Partial<UiState>): UiState {
	return {
		clientId: "c1",
		cwd: "/repo",
		sessionId: "s1",
		conversationId: "conv-1",
		rev: 1,
		messages: [{ id: "u-1", role: "user", content: [{ type: "text", text: "初始问题" }], timestamp: 1000 }],
		streamingMessage: null,
		isStreaming: true,
		model: { id: "m1", name: "Model 1", provider: "p1", vision: true },
		thinkingLevel: "medium",
		availableThinkingLevels: ["low", "medium", "high"],
		queue: { steering: [], followUp: [] },
		tools: [],
		version: 1,
		piConfigured: true,
		piAgentInstalled: true,
		stats: {
			totalMessages: 1,
			tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
			cost: 0,
			contextUsage: { tokens: 15, contextWindow: 128000, percent: 0.01 },
		},
		...overrides,
	};
}

describe("issue #1229: optimistic queue reconciles by idempotency key", () => {
	it("同文本多条排队项按 clientId 逐条核销，不串号", () => {
		const first = recordOptimisticQueueAdd(createOptimisticQueueTracker(), makeState(), {
			text: "继续",
			clientId: "cli-1",
			now: 1000,
		});
		const second = recordOptimisticQueueAdd(first.tracker, first.state, {
			text: "继续",
			clientId: "cli-2",
			now: 1010,
		});
		expect(second.state?.queue.steering).toEqual(["继续", "继续"]);

		// 服务端只确认了第二条（cli-2）：第一条必须继续挂在乐观账上。
		const snapshot = makeState({
			rev: 2,
			queue: {
				steering: ["继续"],
				followUp: [],
				entries: { steering: [{ id: "q-2", clientId: "cli-2", text: "继续" }], followUp: [] },
			},
		});
		const reconciled = reconcileOptimisticQueue(second.tracker, snapshot, 1100);
		expect(reconciled.tracker.adds.map((a) => a.clientId)).toEqual(["cli-1"]);
		expect(reconciled.state.queue.entries?.steering.map((e) => e.clientId)).toEqual(["cli-2", "cli-1"]);
	});

	it("没有幂等键就不画乐观排队气泡（不再靠文本猜）", () => {
		const result = recordOptimisticQueueAdd(createOptimisticQueueTracker(), makeState(), {
			text: "无键消息",
			now: 1000,
		});
		expect(result.tracker.adds).toHaveLength(0);
		expect(result.state?.queue.steering).toEqual([]);
	});

	it("压缩期回执按 clientId 认领回显：正文相同也不误标，回执后不再按 TTL 消失", () => {
		const sent = recordOptimisticPromptEcho(createOptimisticQueueTracker(), makeState({ isStreaming: false }), {
			text: "压缩时发的话",
			clientId: "cli-9",
			now: 1000,
		});
		const mismatched = markOptimisticPromptEchoQueued(sent.tracker, "conv-1", "cli-other", 1100);
		expect(mismatched).toBe(sent.tracker);

		const queued = markOptimisticPromptEchoQueued(sent.tracker, "conv-1", "cli-9", 1200);
		expect(queued.echoes[0]?.queuedAt).toBe(1200);

		// 压缩远比 15 秒长：有回执的回显不按 15 秒回收（只留 10 分钟泄漏上限）。
		const later = reconcileOptimisticPromptEchoes(queued, makeState({ isStreaming: false, rev: 2 }), 1000 + 9 * 60_000);
		expect(later.state.messages.some((m) => m.id.startsWith("echo-"))).toBe(true);
		expect(later.tracker.echoes).toHaveLength(1);
		const leaked = reconcileOptimisticPromptEchoes(
			later.tracker,
			makeState({ isStreaming: false, rev: 3 }),
			1200 + OPTIMISTIC_ECHO_QUEUED_TTL_MS + 1,
		);
		expect(leaked.tracker.echoes).toHaveLength(0);
	});

	it("没有回执的回显仍按 15 秒 TTL 回收，不变成永久幽灵", () => {
		const sent = recordOptimisticPromptEcho(createOptimisticQueueTracker(), makeState({ isStreaming: false }), {
			text: "被拒的消息",
			clientId: "cli-x",
			now: 1000,
		});
		const expired = reconcileOptimisticPromptEchoes(
			sent.tracker,
			makeState({ isStreaming: false }),
			1000 + OPTIMISTIC_ECHO_TTL_MS + 1,
		);
		expect(expired.state.messages.map((m) => m.id)).toEqual(["u-1"]);
		expect(expired.tracker.echoes).toHaveLength(0);
	});

	it("切到别的对话时丢掉无权威帧可兑的乐观项（重连由服务端队列帧直接恢复）", () => {
		const added = recordOptimisticQueueAdd(createOptimisticQueueTracker(), makeState({ conversationId: "conv-A" }), {
			text: "待确认",
			clientId: "cli-a",
			now: 1000,
		});
		const onB = reconcileOptimisticQueue(added.tracker, makeState({ conversationId: "conv-B", rev: 2 }), 1100);
		expect(onB.tracker.adds).toHaveLength(0);
		expect(onB.tracker.bridges ?? []).toHaveLength(0);
	});

	it("从未进过服务端队列且回合已收口：丢掉，不再等 TTL", () => {
		const added = recordOptimisticQueueAdd(createOptimisticQueueTracker(), makeState(), {
			text: "没被收下",
			clientId: "cli-dropped",
			now: 1000,
		});
		const idle = reconcileOptimisticQueue(added.tracker, makeState({ rev: 2, isStreaming: false }), 1100);
		expect(idle.tracker.adds).toHaveLength(0);
		expect(idle.state.queue.steering).toEqual([]);
	});

	it("撤回按服务端条目 id 对账：旧帧按住不闪回，新帧生效即收", () => {
		const queued = makeState({
			queue: {
				steering: ["排队项"],
				followUp: [],
				entries: { steering: [{ id: "q-1", clientId: "cli-r", text: "排队项" }], followUp: [] },
			},
		});
		const removed = recordOptimisticQueueRemove(createOptimisticQueueTracker(), queued, {
			kind: "steer",
			text: "排队项",
			id: "q-1",
			now: 1000,
		});
		expect(removed.tracker.removes[0]).toMatchObject({ id: "q-1", clientId: "cli-r" });
		expect(removed.state?.queue.steering).toEqual([]);

		const stale = reconcileOptimisticQueue(removed.tracker, queued, 1100);
		expect(stale.state.queue.steering).toEqual([]);
		expect(stale.tracker.removes).toHaveLength(1);

		const settled = reconcileOptimisticQueue(
			stale.tracker,
			makeState({ rev: 2, queue: { steering: [], followUp: [] } }),
			1200,
		);
		expect(settled.tracker.removes).toHaveLength(0);
	});

	it("同文本回显按 clientId 精确收口：只收掉真正落账的那一条", () => {
		const idle = makeState({ isStreaming: false });
		const first = recordOptimisticPromptEcho(createOptimisticQueueTracker(), idle, {
			text: "你好",
			clientId: "echo-a",
			now: 1000,
		});
		const second = recordOptimisticPromptEcho(first.tracker, idle, {
			text: "你好",
			clientId: "echo-b",
			now: 1010,
		});
		expect(second.tracker.echoes).toHaveLength(2);

		const landed = makeState({
			isStreaming: false,
			messages: [
				...idle.messages,
				{ id: "u-2", role: "user", clientId: "echo-b", content: [{ type: "text", text: "你好" }], timestamp: 1100 },
			],
		});
		const after = reconcileOptimisticPromptEchoes(second.tracker, landed, 1200);
		expect(after.tracker.echoes.map((e) => e.clientId)).toEqual(["echo-a"]);
		expect(after.state.messages.filter((m) => m.id.startsWith("echo-")).map((m) => m.id)).toEqual(["echo-1"]);
	});

	it("交付后的桥接按 user 消息的 clientId 收口：正文被服务端改写也能对上", () => {
		const added = recordOptimisticQueueAdd(createOptimisticQueueTracker(), makeState(), {
			text: "看图",
			clientId: "cli-v",
			now: 1000,
		});
		const confirmed = reconcileOptimisticQueue(
			added.tracker,
			makeState({
				rev: 2,
				queue: {
					steering: ["看图"],
					followUp: [],
					entries: { steering: [{ id: "q-v", clientId: "cli-v", text: "看图" }], followUp: [] },
				},
			}),
			1100,
		);
		const landed = reconcileOptimisticQueue(
			confirmed.tracker,
			makeState({
				rev: 3,
				queue: { steering: [], followUp: [] },
				messages: [
					...makeState().messages,
					{
						id: "u-2",
						role: "user",
						clientId: "cli-v",
						content: [{ type: "text", text: "看图 <vision-bridge>描述</vision-bridge>" }],
						timestamp: 1200,
					},
				],
			}),
			1300,
		);
		expect(landed.state.queue.steering).toEqual([]);
		expect(landed.tracker.bridges ?? []).toHaveLength(0);
	});

	it("交付瞬间桥接气泡：队列先清空、user 消息后落账时不闪没，落账后收掉", () => {
		const added = recordOptimisticQueueAdd(createOptimisticQueueTracker(), makeState(), {
			text: "插队一句话",
			clientId: "cli-steer",
			now: 1000,
		});
		const confirmed = reconcileOptimisticQueue(
			added.tracker,
			makeState({
				rev: 2,
				queue: {
					steering: ["插队一句话"],
					followUp: [],
					entries: { steering: [{ id: "srv-q1", clientId: "cli-steer", text: "插队一句话" }], followUp: [] },
				},
			}),
			1100,
		);
		expect(confirmed.tracker.adds).toHaveLength(0);
		expect(confirmed.tracker.bridges).toHaveLength(1);

		const handoff = reconcileOptimisticQueue(
			confirmed.tracker,
			makeState({ rev: 3, queue: { steering: [], followUp: [] } }),
			1200,
		);
		expect(handoff.state.queue.steering).toEqual(["插队一句话"]);

		const landed = reconcileOptimisticQueue(
			handoff.tracker,
			makeState({
				rev: 4,
				queue: { steering: [], followUp: [] },
				messages: [
					...makeState().messages,
					{ id: "u-2", role: "user", content: [{ type: "text", text: "插队一句话" }], timestamp: 1200 },
				],
			}),
			1300,
		);
		expect(landed.state.queue.steering).toEqual([]);
		expect(landed.tracker.bridges ?? []).toHaveLength(0);
	});

	it("未经过服务端队列、流式期间直接落账的插队消息立即核销，不与转录重复显示", () => {
		const added = recordOptimisticQueueAdd(createOptimisticQueueTracker(), makeState(), {
			text: "直接注入插队",
			clientId: "cli-direct",
			now: 1000,
		});
		expect(added.state?.queue.steering).toEqual(["直接注入插队"]);

		// 服务端未把该条放进 queue.steering，而是直接写入了 messages，且仍处于 streaming 状态。
		const landed = reconcileOptimisticQueue(
			added.tracker,
			makeState({
				rev: 2,
				isStreaming: true,
				queue: { steering: [], followUp: [] },
				messages: [
					...makeState().messages,
					{
						id: "u-2",
						role: "user",
						clientId: "cli-direct",
						content: [{ type: "text", text: "直接注入插队" }],
						timestamp: 1100,
					},
				],
			}),
			1200,
		);
		expect(landed.state.queue.steering).toEqual([]);
		expect(landed.tracker.adds).toHaveLength(0);
		expect(landed.tracker.bridges ?? []).toHaveLength(0);
	});
});

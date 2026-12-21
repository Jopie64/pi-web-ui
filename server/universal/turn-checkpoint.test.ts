import { afterEach, describe, expect, it, vi } from "vitest";
import { checkpointTurn, scheduleTurnCheckpoint } from "./turn-checkpoint.js";

afterEach(() => {
	vi.useRealTimers();
});

function setup(over: Record<string, unknown> = {}) {
	const turn = {
		cwd: "/w",
		conv: { id: "c1", isEphemeral: false, messages: [{ id: "m1" }] },
		streamingMessage: { id: "a1", content: [{ type: "text", text: "hi" }] },
		streamingText: "hi",
		pendingToolResults: [],
		checkpointTimer: null as ReturnType<typeof setTimeout> | null,
	};
	const host = {
		isDisposed: () => false,
		isCurrentTurn: () => true,
		store: { queueWrite: vi.fn() },
		...over,
	};
	return { turn, host };
}

describe("turn-checkpoint", () => {
	it("落盘在飞消息段与待定工具结果", () => {
		const { turn, host } = setup();
		turn.pendingToolResults.push({ id: "t1" } as never);
		checkpointTurn(host as never, turn as never);
		expect(host.store.queueWrite).toHaveBeenCalledWith(
			"/w",
			expect.objectContaining({ id: "c1", messages: [{ id: "m1" }, turn.streamingMessage, { id: "t1" }] }),
		);
	});

	it("空闲回合不写盘；已销毁或非当前回合直接跳过", () => {
		const idle = setup();
		idle.turn.streamingMessage = null as never;
		checkpointTurn(idle.host as never, idle.turn as never);
		expect(idle.host.store.queueWrite).not.toHaveBeenCalled();

		const disposed = setup({ isDisposed: () => true });
		checkpointTurn(disposed.host as never, disposed.turn as never);
		expect(disposed.host.store.queueWrite).not.toHaveBeenCalled();

		const stale = setup({ isCurrentTurn: () => false });
		checkpointTurn(stale.host as never, stale.turn as never);
		expect(stale.host.store.queueWrite).not.toHaveBeenCalled();
	});

	it("定时检查点 2s 防抖，已有计时器时不重复安排", () => {
		vi.useFakeTimers();
		const { turn, host } = setup();
		scheduleTurnCheckpoint(host as never, turn as never);
		scheduleTurnCheckpoint(host as never, turn as never);
		vi.advanceTimersByTime(2000);
		expect(host.store.queueWrite).toHaveBeenCalledTimes(1);
		expect(turn.checkpointTimer).toBeNull();
	});
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { DetachGrace } from "./detach-grace.js";

afterEach(() => {
	vi.useRealTimers();
});

function setup() {
	vi.useFakeTimers();
	const state = { sinks: 0, disposed: false };
	const onExpire = vi.fn();
	const grace = new DetachGrace(1000, {
		isDisposed: () => state.disposed,
		sinkCount: () => state.sinks,
		onExpire,
	});
	return { grace, state, onExpire };
}

describe("DetachGrace", () => {
	it("断开后在宽限期内可等待，到期才收口", () => {
		const { grace, onExpire } = setup();
		grace.arm();
		expect(grace.canWait()).toBe(true);
		vi.advanceTimersByTime(999);
		expect(onExpire).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(onExpire).toHaveBeenCalledTimes(1);
		expect(grace.canWait()).toBe(false);
	});

	it("宽限期内接入新界面：取消收口", () => {
		const { grace, onExpire } = setup();
		grace.arm();
		grace.noteAttached();
		vi.advanceTimersByTime(2000);
		expect(onExpire).not.toHaveBeenCalled();
		expect(grace.canWait()).toBe(false);
	});

	it("到期时已有 sink 或已销毁：不收口", () => {
		const first = setup();
		first.state.sinks = 1;
		first.grace.arm();
		vi.advanceTimersByTime(1000);
		expect(first.onExpire).not.toHaveBeenCalled();

		const second = setup();
		second.state.disposed = true;
		second.grace.arm();
		vi.advanceTimersByTime(1000);
		expect(second.onExpire).not.toHaveBeenCalled();
	});
});

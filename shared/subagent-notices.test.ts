import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createSubagentNotices,
	renderSubagentNotice,
	shouldAutoNotify,
	type SubagentNoticeItem,
	type SubagentNoticeOptions,
} from "./subagent-notices.js";

const item = (id: string, over: Partial<SubagentNoticeItem> = {}): SubagentNoticeItem => ({
	id,
	type: "explore",
	title: "调查",
	state: "done",
	output: "",
	...over,
});

function harness(over: Partial<SubagentNoticeOptions> = {}) {
	const delivered: Array<{ parentId: string; text: string; at: number }> = [];
	const notified: string[] = [];
	const failed: Array<{ id: string; reason: string }> = [];
	const warned: string[] = [];
	const settled = new Set<string>();
	const notices = createSubagentNotices({
		now: () => Date.now(),
		deliver: async (parentId, text) => {
			delivered.push({ parentId, text, at: Date.now() });
		},
		markNotified: (id) => notified.push(id),
		markNotifyFailed: (id, reason) => failed.push({ id, reason }),
		isNoticeSettled: (id) => settled.has(id),
		warn: (text) => warned.push(text),
		batchDelayMs: 10,
		burstWindowMs: 1000,
		burstMax: 2,
		...over,
	});
	return { notices, delivered, notified, failed, warned, settled };
}

describe("subagent-notices", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("shouldAutoNotify：只有 false 与 manual 关", () => {
		expect(shouldAutoNotify(undefined)).toBe(true);
		expect(shouldAutoNotify(true)).toBe(true);
		expect(shouldAutoNotify(false)).toBe(false);
		expect(shouldAutoNotify("manual")).toBe(false);
	});

	it("renderSubagentNotice：标题、计数、完成/失败徽标、产出摘要取尾部 500 字", () => {
		const output = `${"前".repeat(100)}${"后".repeat(500)}`;
		const text = renderSubagentNotice([item("r1", { output }), item("r2", { state: "failed", error: "boom" })]);
		expect(text).toContain("共有 2 个子代理已完成");
		expect(text).toContain("✅ 正常完成");
		expect(text).toContain("❌ 执行失败（boom）");
		expect(text).not.toContain("前");
		expect(text).toContain("后".repeat(500));
	});

	it("同一父对话在合并窗口内只投一条，并逐个提交", async () => {
		const h = harness();
		h.notices.announce({ parentId: "p1", isDisposed: () => false, item: item("r1") });
		h.notices.announce({ parentId: "p1", isDisposed: () => false, item: item("r2") });
		await vi.advanceTimersByTimeAsync(10);
		expect(h.delivered).toHaveLength(1);
		expect(h.delivered[0].text).toContain("共有 2 个子代理已完成");
		expect(h.notified).toEqual(["r1", "r2"]);
	});

	it("已结清的 run 不再通告", async () => {
		const h = harness();
		h.settled.add("r1");
		h.notices.announce({ parentId: "p1", isDisposed: () => false, item: item("r1") });
		await vi.advanceTimersByTimeAsync(50);
		expect(h.delivered).toEqual([]);
	});

	it("投递失败：不提交，留痕并告警", async () => {
		const h = harness({
			deliver: async () => {
				throw new Error("ws gone");
			},
		});
		h.notices.announce({ parentId: "p1", isDisposed: () => false, item: item("r1") });
		await vi.advanceTimersByTimeAsync(10);
		expect(h.notified).toEqual([]);
		expect(h.failed).toEqual([{ id: "r1", reason: "ws gone" }]);
		expect(h.warned).toHaveLength(1);
	});

	it("父对话已释放：不投递、不提交，义务清空", async () => {
		const h = harness();
		h.notices.announce({ parentId: "p1", isDisposed: () => true, item: item("r1") });
		await vi.advanceTimersByTimeAsync(50);
		expect(h.delivered).toEqual([]);
		expect(h.notified).toEqual([]);
		expect(h.notices.pending()).toBe(0);
	});

	it("窗口内超限：第三批顺延到「上次投递 + 窗口」，不是无限推迟", async () => {
		const h = harness();
		const fire = (id: string) => h.notices.announce({ parentId: "p1", isDisposed: () => false, item: item(id) });

		fire("r1");
		await vi.advanceTimersByTimeAsync(10);
		fire("r2");
		await vi.advanceTimersByTimeAsync(10);
		expect(h.delivered).toHaveLength(2);

		fire("r3");
		await vi.advanceTimersByTimeAsync(50);
		expect(h.delivered).toHaveLength(2); // 顺延中
		expect(h.notices.pending()).toBe(1);

		await vi.advanceTimersByTimeAsync(1000);
		expect(h.delivered).toHaveLength(3);
		expect(h.delivered[2].at - h.delivered[0].at).toBeGreaterThanOrEqual(1000);
	});
});

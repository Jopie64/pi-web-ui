import { afterEach, describe, expect, it, vi } from "vitest";
import {
	makeSubagentTools,
	type SubagentSnapshot,
	type SubagentToolHost,
} from "../../server/core/runtime/subagents.js";
import {
	createSubagentStallTracker,
	formatStallReason,
	isStallError,
	STALL_ERROR_PREFIX,
	STALL_SILENT_OBSERVATIONS,
} from "../../server/core/runtime/subagent-stall.js";
import { DEFAULT_SUBAGENT_STALL_MS, subagentStallThresholdMs } from "../../server/core/runtime/subagent-timeouts.js";
import { classifyModelError } from "../../server/core/runtime/model-error.js";
import { testSettleWaiter } from "../helpers/subagent-settle.js";

const OLD_ENV = { ...process.env };

afterEach(() => {
	for (const key of ["KEEL_SUBAGENT_STALL_MS"]) {
		if (OLD_ENV[key] === undefined) delete process.env[key];
		else process.env[key] = OLD_ENV[key];
	}
});

function runningSnapshot(overrides: Partial<SubagentSnapshot> = {}): SubagentSnapshot {
	return {
		convId: "sa-1",
		type: "general",
		title: "t",
		prompt: "",
		state: "running",
		streaming: true,
		messageCount: 2,
		output: "",
		lastActivityAt: Date.now() - 60_000,
		...overrides,
	};
}

function makeHost(getSnapshot: () => SubagentSnapshot) {
	let current = getSnapshot();
	const failSubagent = vi.fn(async (_id: string, error: string) => {
		current = { ...current, streaming: false, state: "done", error };
	});
	const host: SubagentToolHost = {
		spawnSubagent: vi.fn(async () => "sa-1"),
		getSubagent: vi.fn((id: string) => (id === "sa-1" ? current : undefined)),
		listSubagents: vi.fn(() => [current]),
		steerSubagent: vi.fn(async () => {}),
		stopSubagent: vi.fn(async () => {}),
		failSubagent,
		handoffSubagent: vi.fn(async () => {}),
		listTemplates: vi.fn(() => []),
		isTemplateUsable: vi.fn(() => false),
		waitForSubagentSettle: testSettleWaiter(),
	};
	return {
		host,
		failSubagent,
		setCurrent(next: SubagentSnapshot) {
			current = next;
		},
	};
}

async function getResult(host: SubagentToolHost, lang: () => "en" | "zh" = () => "en") {
	const [tool] = makeSubagentTools(host, lang);
	const result = (await tool.execute!(
		"t1",
		{ action: "get_result", runId: "sa-1" } as never,
		undefined,
		undefined,
		{} as never,
	)) as { content: { text: string }[]; details: Record<string, unknown> };
	return { text: result.content[0].text, details: result.details };
}

describe("subagent stall threshold", () => {
	it("默认 10 分钟；非法值回落默认；0/off 关闭裁定", () => {
		expect(subagentStallThresholdMs({} as NodeJS.ProcessEnv)).toBe(DEFAULT_SUBAGENT_STALL_MS);
		expect(subagentStallThresholdMs({ KEEL_SUBAGENT_STALL_MS: "abc" } as never)).toBe(DEFAULT_SUBAGENT_STALL_MS);
		expect(subagentStallThresholdMs({ KEEL_SUBAGENT_STALL_MS: "0" } as never)).toBe(0);
		expect(subagentStallThresholdMs({ KEEL_SUBAGENT_STALL_MS: "off" } as never)).toBe(0);
		expect(subagentStallThresholdMs({ KEEL_SUBAGENT_STALL_MS: "1234" } as never)).toBe(1234);
	});
});

describe("createSubagentStallTracker", () => {
	it("单次静默不判停滞；连续两次静默超过窗口才判", () => {
		const tracker = createSubagentStallTracker();
		const now = 10_000_000;
		const snap = { streaming: true, lastActivityAt: now - 5_000 };
		const first = tracker.observe("sa-1", snap, { now, thresholdMs: 1_000 });
		expect(first).toMatchObject({ stalled: false, silent: true, silentCount: 1 });
		const second = tracker.observe("sa-1", snap, { now: now + 100, thresholdMs: 1_000 });
		expect(second.stalled).toBe(true);
		expect(second.silentCount).toBe(STALL_SILENT_OBSERVATIONS);
		expect(second.reason).toContain(STALL_ERROR_PREFIX);
		expect(second.reason).toContain("no-activity");
	});

	it("活动刷新或回到窗口内会清零；终态清理观测记录", () => {
		const tracker = createSubagentStallTracker();
		const now = 10_000_000;
		const stale = { streaming: true, lastActivityAt: now - 5000 };
		expect(tracker.observe("a", stale, { now, thresholdMs: 1000 }).silentCount).toBe(1);
		const fresh = { streaming: true, lastActivityAt: now + 500 };
		expect(tracker.observe("a", fresh, { now: now + 500, thresholdMs: 1000 })).toMatchObject({
			stalled: false,
			silentCount: 0,
		});
		tracker.observe("a", stale, { now: now + 500, thresholdMs: 1000 });
		expect(
			tracker.observe("a", { streaming: false, lastActivityAt: now - 5000 }, { now: now + 500, thresholdMs: 1000 }),
		).toMatchObject({
			stalled: false,
			silentCount: 0,
		});
	});

	it("没有活动时间戳时以首次观测时刻为基线", () => {
		const tracker = createSubagentStallTracker();
		const snap = { streaming: true };
		expect(tracker.observe("a", snap, { now: 1000, thresholdMs: 100 })).toMatchObject({
			stalled: false,
			silent: false,
		});
		expect(tracker.observe("a", snap, { now: 1200, thresholdMs: 100 })).toMatchObject({
			stalled: false,
			silent: true,
			silentCount: 1,
		});
		expect(tracker.observe("a", snap, { now: 1300, thresholdMs: 100 }).stalled).toBe(true);
	});

	it("阈值 <= 0 时不做裁定", () => {
		const tracker = createSubagentStallTracker();
		const snap = { streaming: true, lastActivityAt: 1 };
		expect(tracker.observe("a", snap, { now: 1_000_000, thresholdMs: 0 })).toMatchObject({
			stalled: false,
			silent: false,
		});
	});
});

describe("get_result stall detection", () => {
	it("单次静默仍返回 running；第二次静默以 failed 收口并给出 stall 原因", async () => {
		process.env.KEEL_SUBAGENT_STALL_MS = "1000";
		const fixture = makeHost(() => runningSnapshot());
		const first = await getResult(fixture.host);
		expect(first.text).toContain("still running");
		expect(fixture.host.failSubagent).not.toHaveBeenCalled();
		const second = await getResult(fixture.host);
		expect(fixture.failSubagent).toHaveBeenCalledTimes(1);
		expect(fixture.failSubagent).toHaveBeenCalledWith("sa-1", expect.stringContaining(STALL_ERROR_PREFIX));
		expect(second.text).not.toContain("still running");
		expect(second.text).toMatch(/stall|停滞/i);
		expect(isStallError(fixture.failSubagent.mock.calls[0]?.[1])).toBe(true);
		const classified = classifyModelError(String(fixture.failSubagent.mock.calls[0]?.[1]));
		expect(classified.kind).toBe("stall");
	});

	it("持续推进的子代理（活动时间在窗口内刷新）永不被停滞规则终止", async () => {
		process.env.KEEL_SUBAGENT_STALL_MS = "1000";
		const fixture = makeHost(() => runningSnapshot({ lastActivityAt: Date.now() }));
		for (let i = 0; i < 4; i++) {
			const r = await getResult(fixture.host);
			expect(r.text).toContain("still running");
		}
		expect(fixture.failSubagent).not.toHaveBeenCalled();
	});

	it("KEEL_SUBAGENT_STALL_MS=0 关闭裁定：多次静默也不终止", async () => {
		process.env.KEEL_SUBAGENT_STALL_MS = "0";
		const fixture = makeHost(() => runningSnapshot({ lastActivityAt: 1 }));
		for (let i = 0; i < 3; i++) await getResult(fixture.host);
		expect(fixture.failSubagent).not.toHaveBeenCalled();
	});

	it("wait_all 的轮询切片也累计静默观测并在第二次收口停滞运行", async () => {
		process.env.KEEL_SUBAGENT_STALL_MS = "1000";
		const fixture = makeHost(() => runningSnapshot());
		const host = fixture.host;
		host.waitForSubagentSettle = vi.fn(async (ids: string[], opts: { timeoutMs: number; signal?: AbortSignal }) => {
			void ids;
			void opts;
			return "timeout" as const;
		});
		const [tool] = makeSubagentTools(host, () => "en");
		const result = (await tool.execute!(
			"t1",
			{ action: "wait_all", runIds: ["sa-1"], timeoutSeconds: 5 } as never,
			undefined,
			undefined,
			{} as never,
		)) as { content: { text: string }[] };
		expect(fixture.failSubagent).toHaveBeenCalledTimes(1);
		expect(fixture.failSubagent).toHaveBeenCalledWith("sa-1", expect.stringContaining(STALL_ERROR_PREFIX));
		expect(result.content[0].text).toMatch(/stall|停滞/i);
	});

	it("formatStallReason 输出可辨别的 stall: no-activity 原因", () => {
		const reason = formatStallReason(12_345, 10_000, 1_700_000_000_000);
		expect(reason.startsWith(STALL_ERROR_PREFIX)).toBe(true);
		expect(reason).toContain("12s");
		expect(reason).toContain("10s");
		expect(isStallError(reason)).toBe(true);
		expect(isStallError("quota exceeded")).toBe(false);
	});
});

import { describe, expect, it, vi } from "vitest";
import type { BaseAgentDriver } from "./driver-base.js";
import {
	residentSnapshots,
	startUniversalResidentSweep,
	sweepUniversalResidents,
	type ResidentEvictionHost,
} from "./resident-eviction.js";
import type { UniversalConversation } from "./universal-types.js";

function conv(id: string, over: Partial<UniversalConversation> = {}): UniversalConversation {
	return {
		id,
		cwd: "/repo/app",
		title: id,
		messages: [],
		createdAt: 1_000,
		updatedAt: 1_000,
		...over,
	};
}

function fakeDriver(): BaseAgentDriver & { dispose: ReturnType<typeof vi.fn> } {
	return { dispose: vi.fn() } as unknown as BaseAgentDriver & { dispose: ReturnType<typeof vi.fn> };
}

function makeHost(conversations: UniversalConversation[], opts: { activeId?: string; streaming?: Set<string> } = {}) {
	const driver = fakeDriver();
	const otherDrivers = new Map<string, BaseAgentDriver>();
	const map = new Map(conversations.map((c) => [c.id, c]));
	const emitConversations = vi.fn();
	const flushSnapshot = vi.fn();
	const refreshSessions = vi.fn(async () => {});
	const releaseUiBridge = vi.fn();
	const host: ResidentEvictionHost = {
		disposed: false,
		engine: "claude",
		activeConvId: opts.activeId ?? "",
		conversations: map,
		conversationDrivers: otherDrivers,
		driver,
		questionCreatedAt: new Map(),
		isTurnActive: (id) => opts.streaming?.has(id) ?? false,
		releaseUiBridge,
		emitConversations,
		flushSnapshot,
		refreshSessions,
	};
	return { host, map, otherDrivers, driver, emitConversations, flushSnapshot, refreshSessions, releaseUiBridge };
}

describe("residentSnapshots（驻留快照的保护判定）", () => {
	it("当前激活 / 在跑 / 置顶 / 待提问 / 未落盘 / 只读原生子会话 / 常驻执行对话 都不可淘汰", () => {
		const { host } = makeHost(
			[
				conv("active"),
				conv("streaming"),
				conv("pinned", { pinned: true }),
				conv("asking"),
				conv("ephemeral", { isEphemeral: true }),
				conv("native", { subagentReadOnly: true }),
				conv("delegate-target"),
				conv("parent", { delegateConvId: "delegate-target" }),
				conv("idle"),
			],
			{ activeId: "active", streaming: new Set(["streaming"]) },
		);
		host.questionCreatedAt.set("asking", 1);
		const byId = new Map(residentSnapshots(host).map((s) => [s.key.id, s]));
		for (const id of ["active", "streaming", "pinned", "asking", "ephemeral", "native", "delegate-target"]) {
			expect(byId.get(id)?.protected, id).toBe(true);
		}
		expect(byId.get("idle")?.protected).toBe(false);
		expect(byId.get("parent")?.protected).toBe(false);
	});
});

describe("sweepUniversalResidents（驻留上限 + 空闲淘汰）", () => {
	it("超上限且空闲够久才放掉：最久没活动的先走，受保护的留着", async () => {
		const now = 100_000;
		const { host, map, emitConversations, flushSnapshot, refreshSessions } = makeHost(
			[
				conv("pinned", { pinned: true, updatedAt: 1 }),
				conv("oldest", { updatedAt: 1_000 }),
				conv("middle", { updatedAt: 2_000 }),
				conv("newest", { updatedAt: 99_000 }),
			],
			{ activeId: "pinned" },
		);
		const evicted = await sweepUniversalResidents(host, { maxResident: 2, idleMs: 10_000, now: () => now });
		expect(evicted).toEqual(["oldest", "middle"]);
		expect(Array.from(map.keys()).sort()).toEqual(["newest", "pinned"]);
		expect(emitConversations).toHaveBeenCalledTimes(1);
		expect(flushSnapshot).toHaveBeenCalledTimes(1);
		expect(refreshSessions).toHaveBeenCalledTimes(1);
	});

	it("没超上限 / 空闲不够久 → 什么都不动，也不发帧", async () => {
		const { host, map, emitConversations } = makeHost([
			conv("a", { updatedAt: 1_000 }),
			conv("b", { updatedAt: 2_000 }),
		]);
		expect(await sweepUniversalResidents(host, { maxResident: 5, idleMs: 10_000, now: () => 100_000 })).toEqual([]);
		expect(await sweepUniversalResidents(host, { maxResident: 1, idleMs: 10_000, now: () => 2_500 })).toEqual([]);
		expect(map.size).toBe(2);
		expect(emitConversations).not.toHaveBeenCalled();
	});

	it("淘汰真放掉资源：专属驱动 dispose、UI 桥条目 release，共享驱动不动", async () => {
		const { host, map, otherDrivers, driver, releaseUiBridge } = makeHost([
			conv("with-driver", { updatedAt: 1_000 }),
			conv("shared-driver", { updatedAt: 1_000 }),
		]);
		const own = fakeDriver();
		otherDrivers.set("with-driver", own);
		otherDrivers.set("shared-driver", driver);

		await sweepUniversalResidents(host, { maxResident: 0, idleMs: 1_000, now: () => 100_000 });
		expect(own.dispose).toHaveBeenCalledTimes(1);
		expect(driver.dispose).not.toHaveBeenCalled();
		expect(otherDrivers.size).toBe(0);
		expect(releaseUiBridge).toHaveBeenCalledWith("with-driver");
		expect(releaseUiBridge).toHaveBeenCalledWith("shared-driver");
		expect(map.size).toBe(0);
	});

	it("席位已 dispose 时不动", async () => {
		const { host, emitConversations } = makeHost([conv("a", { updatedAt: 1_000 })]);
		(host as { disposed: boolean }).disposed = true;
		expect(await sweepUniversalResidents(host, { maxResident: 0, idleMs: 0, now: () => 100_000 })).toEqual([]);
		expect(emitConversations).not.toHaveBeenCalled();
	});
});

describe("startUniversalResidentSweep（定时巡检）", () => {
	it("按巡检间隔跑淘汰；dispose 后下一次巡检自停", async () => {
		vi.useFakeTimers();
		try {
			const { host, map } = makeHost([conv("old", { updatedAt: 1_000 })]);
			const stop = startUniversalResidentSweep(host, {
				maxResident: 0,
				idleMs: 1_000,
				sweepMs: 5_000,
				now: () => 100_000,
			});
			await vi.advanceTimersByTimeAsync(5_000);
			expect(map.size).toBe(0);
			(host as { disposed: boolean }).disposed = true;
			await vi.advanceTimersByTimeAsync(10_000);
			stop();
		} finally {
			vi.useRealTimers();
		}
	});
});

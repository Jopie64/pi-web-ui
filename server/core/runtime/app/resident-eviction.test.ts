import { describe, expect, it, vi } from "vitest";
import { Conversation, ConversationRegistry, type ConversationInit } from "../kernel/conversation/index.js";
import type { DisplaceRetainFacts } from "../domains/sessions/retain.js";
import {
	piResidentSnapshots,
	startPiResidentSweep,
	sweepPiResidents,
	type PiResidentEvictionHost,
} from "./resident-eviction.js";

function conv(id: string, over: Partial<ConversationInit> = {}): Conversation {
	return new Conversation({
		id,
		clientId: "test-client",
		cwd: "/repo/app",
		kind: "user",
		createdAt: 1_000,
		...over,
	});
}

interface HostFlags {
	activeId?: string;
	turnInFlight?: Set<string>;
	pinned?: Set<string>;
	question?: Set<string>;
	nativeCli?: Set<string>;
	externalParent?: Set<string>;
	delegateTargets?: Set<string>;
	evidence?: Record<string, Partial<DisplaceRetainFacts>>;
	disposed?: boolean;
	dismissThrows?: Set<string>;
}

function makeHost(conversations: Conversation[], flags: HostFlags = {}) {
	const registry = new ConversationRegistry<Conversation>();
	for (const c of conversations) registry.add(c);
	if (flags.activeId) registry.activate(flags.activeId);
	const dismissed: string[] = [];
	const host: PiResidentEvictionHost = {
		isDisposed: () => flags.disposed === true,
		registry,
		isTurnInFlight: (id) => flags.turnInFlight?.has(id) === true,
		isPinned: (id) => flags.pinned?.has(id) === true,
		hasQuestionOf: (id) => flags.question?.has(id) === true,
		hasNativeCli: (id) => flags.nativeCli?.has(id) === true,
		hasExternalSubagentChild: (id) => flags.externalParent?.has(id) === true,
		isDelegateTarget: (c) => flags.delegateTargets?.has(c.id) === true,
		retainEvidence: (c) => flags.evidence?.[c.id] ?? {},
		dismiss: async (id) => {
			if (flags.dismissThrows?.has(id)) throw new Error("dismiss failed");
			const c = registry.get(id);
			if (c) {
				c.retire();
				c.finishRetire();
				registry.remove(id);
			}
			dismissed.push(id);
		},
	};
	return { host, registry, dismissed, flags };
}

describe("piResidentSnapshots（驻留快照的保护判定）", () => {
	it("激活 / 在跑 / 压缩中 / 在飞 / 置顶 / 待提问 / 原生 CLI / 草稿 / 子代理 / 只读 都不可淘汰", () => {
		const running = conv("running");
		running.beginTurn(2_000);
		const compacting = conv("compacting");
		compacting.setCompaction({ reason: "auto", startedAt: 2_000, phase: "running" });
		const queued = conv("queued");
		queued.queues.enqueue("steer", "next", {});
		const { host } = makeHost(
			[
				conv("active"),
				running,
				compacting,
				queued,
				conv("in-flight"),
				conv("pinned"),
				conv("asking"),
				conv("native-cli"),
				conv("draft", { ephemeral: true }),
				conv("subagent", { kind: "subagent" }),
				conv("read-only", { readOnly: true }),
				conv("idle"),
			],
			{
				activeId: "active",
				turnInFlight: new Set(["in-flight"]),
				pinned: new Set(["pinned"]),
				question: new Set(["asking"]),
				nativeCli: new Set(["native-cli"]),
			},
		);
		const byId = new Map(piResidentSnapshots(host).map((s) => [s.key.id, s]));
		for (const id of [
			"active",
			"running",
			"compacting",
			"queued",
			"in-flight",
			"pinned",
			"asking",
			"native-cli",
			"draft",
			"subagent",
			"read-only",
		]) {
			expect(byId.get(id)?.protected, id).toBe(true);
		}
		expect(byId.get("idle")?.protected).toBe(false);
	});

	it("血缘 / 委派 / 跨引擎父对话 / 宿主证据（子代理运行、等唤醒、后台任务、终端、评审、向导、在飞、在流）都不可淘汰", () => {
		const child = conv("child", { kind: "child", parentId: "parent" });
		const { host } = makeHost(
			[
				conv("parent"),
				child,
				conv("external-parent"),
				conv("delegate-target", { kind: "child", parentId: "reviewer" }),
				conv("subagent-run"),
				conv("pending-wake"),
				conv("bg-task"),
				conv("terminals"),
				conv("reviewing"),
				conv("wizard"),
				conv("prompt-in-flight"),
				conv("streaming"),
				conv("idle"),
			],
			{
				externalParent: new Set(["external-parent"]),
				delegateTargets: new Set(["delegate-target"]),
				evidence: {
					"subagent-run": { hasActiveSubagentRun: true },
					"pending-wake": { hasPendingWake: true },
					"bg-task": { hasRunningBackgroundTask: true },
					terminals: { openTerminals: 1 },
					reviewing: { reviewing: true },
					wizard: { wizardRunning: true },
					"prompt-in-flight": { promptInFlight: true },
					streaming: { streaming: true },
				},
			},
		);
		const byId = new Map(piResidentSnapshots(host).map((s) => [s.key.id, s]));
		for (const id of [
			"parent",
			"external-parent",
			"delegate-target",
			"subagent-run",
			"pending-wake",
			"bg-task",
			"terminals",
			"reviewing",
			"wizard",
			"prompt-in-flight",
			"streaming",
		]) {
			expect(byId.get(id)?.protected, id).toBe(true);
		}
		expect(byId.get("child")?.protected).toBe(false);
		expect(byId.get("idle")?.protected).toBe(false);
	});

	it("宿主证据扫描抛错按「不知道」处理，不把对话判成可淘汰之外的事故", () => {
		const { host } = makeHost([conv("idle")]);
		host.retainEvidence = () => {
			throw new Error("scan failed");
		};
		const snaps = piResidentSnapshots(host);
		expect(snaps).toHaveLength(1);
		expect(snaps[0]?.protected).toBe(false);
	});
});

describe("sweepPiResidents（驻留上限 + 空闲淘汰）", () => {
	it("超上限且空闲够久才放掉：最久没活动的先走，受保护的留着", async () => {
		const now = 100_000;
		const pinned = conv("pinned", { createdAt: 1 });
		const oldest = conv("oldest", { createdAt: 1_000 });
		const middle = conv("middle", { createdAt: 2_000 });
		const newest = conv("newest", { createdAt: 99_000 });
		const { host, registry, dismissed } = makeHost([pinned, oldest, middle, newest], {
			activeId: "pinned",
			pinned: new Set(["pinned"]),
		});
		const evicted = await sweepPiResidents(host, { maxResident: 2, idleMs: 10_000, now: () => now });
		expect(evicted).toEqual(["oldest", "middle"]);
		expect(dismissed).toEqual(["oldest", "middle"]);
		expect(
			registry
				.list()
				.map((c) => c.id)
				.sort(),
		).toEqual(["newest", "pinned"]);
		expect(evicted.includes("pinned")).toBe(false);
	});

	it("没超上限 / 空闲不够久 → 什么都不动", async () => {
		const { host, registry, dismissed } = makeHost([conv("a", { createdAt: 1_000 }), conv("b", { createdAt: 2_000 })]);
		expect(await sweepPiResidents(host, { maxResident: 5, idleMs: 10_000, now: () => 100_000 })).toEqual([]);
		expect(await sweepPiResidents(host, { maxResident: 1, idleMs: 10_000, now: () => 2_500 })).toEqual([]);
		expect(registry.size()).toBe(2);
		expect(dismissed).toEqual([]);
	});

	it("单条放不掉（dismiss 抛错）不拦住其余淘汰；已 dispose 的席位一条都不放", async () => {
		const { host, registry, flags } = makeHost(
			[conv("a", { createdAt: 1_000 }), conv("b", { createdAt: 1_000 }), conv("c", { createdAt: 1_000 })],
			{ dismissThrows: new Set(["a"]) },
		);
		const evicted = await sweepPiResidents(host, { maxResident: 0, idleMs: 1, now: () => 100_000 });
		expect(evicted).toEqual(["b", "c"]);
		expect(registry.has("a")).toBe(true);

		flags.disposed = true;
		expect(await sweepPiResidents(host, { maxResident: 0, idleMs: 1, now: () => 100_000 })).toEqual([]);
		expect(registry.has("a")).toBe(true);
	});
});

describe("startPiResidentSweep（定时巡检）", () => {
	it("按 sweepMs 巡检；dispose 后下一次自己停；返回的停止函数立刻停", async () => {
		vi.useFakeTimers();
		try {
			const { host, dismissed, flags } = makeHost(
				[conv("old", { createdAt: 1_000 }), conv("fresh", { createdAt: 99_000 })],
				{},
			);
			const stop = startPiResidentSweep(host, { maxResident: 1, idleMs: 10_000, sweepMs: 1_000, now: () => 100_000 });
			await vi.advanceTimersByTimeAsync(1_000);
			expect(dismissed).toEqual(["old"]);

			flags.disposed = true;
			await vi.advanceTimersByTimeAsync(5_000);
			expect(dismissed).toEqual(["old"]);
			stop();
		} finally {
			vi.useRealTimers();
		}
	});
});

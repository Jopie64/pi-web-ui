/**
 * Responsibility: 席位级跨页可见性与过户（universal / durable 共用 `seat-takeover`）。
 * Invariants: 「另一处」行只透出别的席位真的握着的对话（空白对话要跑起来或有问卷才出行）；
 *   过户必须「先放手、再接手」——正在跑的一律拒绝，接手失败要原路退回原席位。
 */
import { describe, expect, it } from "vitest";
import type { UniversalConversation } from "../../server/universal/universal-types.js";
import type { UniversalSession } from "../../server/universal/universal-session.js";
import {
	listSeatElsewhere,
	takeOverSeatConversation,
	type SeatTakeoverDeps,
} from "../../server/universal/seat-takeover.js";

const WORK = "/work/demo";

function conv(id: string, title: string, extra: Partial<UniversalConversation> = {}): UniversalConversation {
	return { id, title, cwd: WORK, createdAt: 1, updatedAt: 2, messages: [], ...extra };
}

interface FakeSeat {
	seat: UniversalSession;
	convs: Map<string, UniversalConversation>;
	notices: { level: string; text: string }[];
	calls: string[];
}

function fakeSeat(
	opts: {
		cwd?: string;
		convs?: UniversalConversation[];
		streaming?: string[];
		questions?: Record<string, string>;
		adoptOk?: boolean;
		/** 席位当前对话（「握着」的判据之一），缺省是第一份。 */
		activeId?: string;
	} = {},
): FakeSeat {
	const cwd = opts.cwd ?? WORK;
	const convs = new Map((opts.convs ?? []).map((c) => [c.id, c]));
	const streaming = new Set(opts.streaming ?? []);
	const questions = new Map(Object.entries(opts.questions ?? {}));
	const notices: { level: string; text: string }[] = [];
	const calls: string[] = [];
	let activeId = opts.activeId ?? [...convs.keys()][0] ?? "";
	const seat = {
		cwd,
		activeConversationId: () => activeId,
		heldConversations: () => [...convs.values()],
		heldConversationStreaming: (id: string) => streaming.has(id),
		heldQuestionTitle: (id: string) => questions.get(id),
		heldConversationHasQuestion: (id: string) => questions.has(id),
		emitNotice: (level: string, text: string) => notices.push({ level, text }),
		republishConversations: () => {},
		async dismissConversation(id: string): Promise<void> {
			calls.push(`dismiss:${id}`);
			convs.delete(id);
		},
		async adoptHeldConversation(id: string): Promise<boolean> {
			calls.push(`adopt:${id}`);
			if (opts.adoptOk === false) return false;
			return true;
		},
	};
	return { seat: seat as unknown as UniversalSession, convs, notices, calls };
}

function depsOf(seats: Record<string, FakeSeat>): { deps: SeatTakeoverDeps; changed: string[] } {
	const changed: string[] = [];
	const sessions = new Map(Object.entries(seats).map(([id, s]) => [id, s.seat]));
	const deps: SeatTakeoverDeps = {
		sessions,
		notifyChanged: (exclude) => changed.push(exclude ?? "*"),
	};
	return { deps, changed };
}

describe("席位「另一处」行（listSeatElsewhere）", () => {
	it("透出别的席位命名的对话，并标好 owner / convId", () => {
		const a = fakeSeat({ convs: [conv("c-1", "审查登录")] });
		const b = fakeSeat();
		const rows = listSeatElsewhere(depsOf({ A: a, B: b }).deps.sessions, "B");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			title: "审查登录",
			owner: "A",
			convId: "c-1",
			independent: true,
			isStreaming: false,
		});
	});

	it("空白未命名的新对话不出行；跑起来的 / 挂着问卷的照出", () => {
		const rowsOf = (seat: FakeSeat) => listSeatElsewhere(depsOf({ A: seat, B: fakeSeat() }).deps.sessions, "B");

		expect(rowsOf(fakeSeat({ convs: [conv("c-blank", "新对话")] }))).toHaveLength(0);
		expect(rowsOf(fakeSeat({ convs: [conv("c-run", "新对话")], streaming: ["c-run"] }))).toMatchObject([
			{ convId: "c-run", isStreaming: true },
		]);
		expect(rowsOf(fakeSeat({ convs: [conv("c-q", "新对话")], questions: { "c-q": "要发布吗？" } }))).toMatchObject([
			{ convId: "c-q", hasQuestion: true, questionTitle: "要发布吗？" },
		]);
	});

	it("本页自己握着同一条（同 id）不重复出行；子代理行只对无人值守持有方透出", () => {
		const a = fakeSeat({
			convs: [
				conv("c-1", "对话"),
				conv("c-sub", "子代理", { isSubagent: true, subagentParentId: "c-1" }),
				conv("c-sub-run", "子代理在跑", { isSubagent: true, subagentParentId: "c-1" }),
			],
			streaming: ["c-sub-run"],
		});
		const b = fakeSeat({ convs: [conv("c-1", "对话")], activeId: "c-1" });
		const rows = listSeatElsewhere(depsOf({ A: a, B: b }).deps.sessions, "B");
		// 同 id 那条被本页挡掉；已结束的子代理对普通页面不透出；在跑的子代理照出（且带 parentId）
		expect(rows.map((r) => r.convId)).toEqual(["c-sub-run"]);
		expect(rows[0]).toMatchObject({ isSubagent: true, parentId: "c-1" });
	});

	it("别人只是从共享存储惰性载入的历史副本（不是当前对话、没在跑、没问卷）不算「握着」", () => {
		const a = fakeSeat({
			convs: [conv("c-active", "正在看"), conv("c-hydrated", "历史副本")],
			activeId: "c-active",
		});
		const rows = listSeatElsewhere(depsOf({ A: a, B: fakeSeat() }).deps.sessions, "B");
		expect(rows.map((r) => r.convId)).toEqual(["c-active"]);
	});

	it("无人值守持有方（插件 / 定时任务）的行标 pseudo，在跑的子代理也透出", () => {
		const plugin = fakeSeat({
			convs: [conv("p-1", "报告"), conv("p-sub", "子代理", { isSubagent: true, subagentParentId: "p-1" })],
			activeId: "p-1",
			streaming: ["p-sub"],
		});
		const rows = listSeatElsewhere(depsOf({ "plugin:qq:main": plugin, B: fakeSeat() }).deps.sessions, "B");
		expect(rows.map((r) => r.convId).sort()).toEqual(["p-1", "p-sub"]);
		expect(rows.every((r) => r.pseudo === true)).toBe(true);
	});
});

describe("席位过户（takeOverSeatConversation）", () => {
	it("成功路径：先放手再接手，双方各一条回执，旁观席位刷新", async () => {
		const a = fakeSeat({ convs: [conv("c-1", "审查登录")] });
		const b = fakeSeat();
		const { deps, changed } = depsOf({ A: a, B: b });

		expect(await takeOverSeatConversation(deps, "B", "A", "c-1")).toBe(true);
		expect(a.calls).toEqual(["dismiss:c-1"]);
		expect(b.calls).toEqual(["adopt:c-1"]);
		expect(a.notices.some((n) => n.text.includes("已过户到另一处"))).toBe(true);
		expect(b.notices.some((n) => n.text.includes("已将"))).toBe(true);
		expect(changed).toHaveLength(1);
	});

	it("接手失败：原样退回来源，双方如实回执", async () => {
		const a = fakeSeat({ convs: [conv("c-1", "审查登录")] });
		const b = fakeSeat({ adoptOk: false });
		const { deps } = depsOf({ A: a, B: b });

		expect(await takeOverSeatConversation(deps, "B", "A", "c-1")).toBe(false);
		expect(a.calls).toEqual(["dismiss:c-1", "adopt:c-1"]);
		expect(b.notices.some((n) => n.level === "warning" && n.text.includes("退回原页面"))).toBe(true);
		expect(a.notices.some((n) => n.text.includes("已退回本页"))).toBe(true);
	});

	it("正在跑的对话一律拒绝，也不许动来源的持有", async () => {
		const a = fakeSeat({ convs: [conv("c-1", "审查登录")], streaming: ["c-1"] });
		const b = fakeSeat();
		const { deps } = depsOf({ A: a, B: b });

		expect(await takeOverSeatConversation(deps, "B", "A", "c-1")).toBe(false);
		expect(a.calls).toEqual([]);
		expect(b.notices[0].text).toContain("正在对方那边运行");
	});

	it("子代理 / 跨项目 / 对方已不存在：都是可分辨的拒绝，不搬任何东西", async () => {
		const sub = fakeSeat({ convs: [conv("c-sub", "子代理", { isSubagent: true, subagentParentId: "c-1" })] });
		const other = fakeSeat({ convs: [conv("c-1", "别的项目", { cwd: "/work/other" })] });
		const empty = fakeSeat();

		const one = depsOf({ A: sub, B: fakeSeat() });
		expect(await takeOverSeatConversation(one.deps, "B", "A", "c-sub")).toBe(false);
		expect(one.deps.sessions.get("B") && sub.calls).toEqual([]);

		const two = depsOf({ A: other, B: fakeSeat() });
		expect(await takeOverSeatConversation(two.deps, "B", "A", "c-1")).toBe(false);
		expect(other.calls).toEqual([]);

		const three = depsOf({ A: empty, B: fakeSeat() });
		expect(await takeOverSeatConversation(three.deps, "B", "A", "gone")).toBe(false);
	});

	it("目标页没挂载这台引擎：直接放弃，不给对方发半条回执", async () => {
		const a = fakeSeat({ convs: [conv("c-1", "审查登录")] });
		const { deps } = depsOf({ A: a });
		expect(await takeOverSeatConversation(deps, "B", "A", "c-1")).toBe(false);
		expect(a.calls).toEqual([]);
		expect(a.notices).toEqual([]);
	});
});

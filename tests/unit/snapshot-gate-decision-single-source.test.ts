/**
 * 出帧闸「决策表」单源守卫（docs/single-source-remediation.md §五 第 1 项，批次 N）。
 *
 * 两套闸（扇出用的 `server/snapshot-channel.ts` 与 pi 引擎的
 * `packages/keel/src/domains/snapshots/publisher.ts`）各自实现过一份「跳 / 增量 / 全量」判定。
 * 现在**决策表只有一份**：`domains/snapshots/snapshot-plan.ts` 的 `planSnapshot`。
 *
 * 分工保持不变（不是「两套闸」，是两种帧生产者）：
 * - 决策表：`planSnapshot`（唯一）；
 * - 基线归属：都是**每 sink 一份**（扇出/多 tab 各自进度不同，共用会话级基线会让落后方必然失配）；
 * - 节流/合并：pi 在 `planSnapshot` 的间隔闸里，通用引擎在 `universal-session` 的调帧层——
 *   所以扇出闸调用时 `immediate: true`，不在这一层重复判间隔；
 * - 帧组装：各自按自己的帧形状拼（`UiState` 直接拼 vs 走 builders），这部分不合并。
 *
 * 本守卫用**同一张场景表**同时驱动 `planSnapshot` 与真实的 `SnapshotChannel`，证明两者判定一致。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { planSnapshot } from "../../packages/keel/src/domains/snapshots/snapshot-plan.js";
import { SnapshotChannel, snapshotContentKey, type SnapshotProduct } from "../../server/snapshot-channel.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function source(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

const CONV = "c1";

function product(
	over: Partial<SnapshotProduct> & { ids?: readonly string[]; extra?: Record<string, unknown> } = {},
): SnapshotProduct {
	const ids = over.ids ?? ["m1"];
	const light = { sessionId: CONV, isStreaming: false, ...(over.extra ?? {}) } as SnapshotProduct["light"];
	const p: SnapshotProduct = {
		conversationId: over.conversationId ?? CONV,
		rev: over.rev ?? 1,
		contentKey: over.contentKey ?? snapshotContentKey(light),
		light,
		messages: ids.map((id) => ({ id, role: "user", content: [], timestamp: 0 })) as SnapshotProduct["messages"],
		ids,
	};
	return { ...p, ...over, light };
}

type Row = {
	name: string;
	primed?: SnapshotProduct;
	push: SnapshotProduct;
	options?: { force?: boolean; since?: number };
	dropped?: boolean;
	expected: "skipped" | "delta" | "full" | "dropped";
};

const ROWS: Row[] = [
	{ name: "新 sink 第一帧：全量", push: product(), expected: "full" },
	{
		name: "同内容重复帧：不发",
		primed: product({ rev: 1 }),
		push: product({ rev: 2 }),
		expected: "skipped",
	},
	{
		name: "纯追加：增量",
		primed: product({ rev: 1, ids: ["m1"] }),
		push: product({ rev: 2, ids: ["m1", "m2"] }),
		expected: "delta",
	},
	{
		name: "非追加（消息被替换）：全量",
		primed: product({ rev: 1, ids: ["m1"] }),
		push: product({ rev: 2, ids: ["m9"], extra: { isStreaming: true } }),
		expected: "full",
	},
	{
		name: "换会话：全量",
		primed: product({ rev: 1 }),
		push: product({ rev: 2, conversationId: "c2" }),
		expected: "full",
	},
	{
		name: "force：内容没变也发全量",
		primed: product({ rev: 1 }),
		push: product({ rev: 2 }),
		options: { force: true },
		expected: "full",
	},
	{
		name: "since 命中且纯追加：增量",
		primed: product({ rev: 5, ids: ["m1"] }),
		push: product({ rev: 6, ids: ["m1", "m2"] }),
		options: { since: 5 },
		expected: "delta",
	},
	{
		name: "since 对不上：全量（不信任客户端）",
		primed: product({ rev: 5, ids: ["m1"] }),
		push: product({ rev: 6, ids: ["m1", "m2"] }),
		options: { since: 3 },
		expected: "full",
	},
	{
		name: "交付被丢弃：dropped（基线不提交）",
		primed: product({ rev: 1 }),
		push: product({ rev: 2, ids: ["m1", "m2"] }),
		dropped: true,
		expected: "dropped",
	},
];

describe("出帧闸：决策表单源", () => {
	it("两套闸都调同一个 planSnapshot（不再各自判定）", () => {
		expect(source("server/snapshot-channel.ts")).toContain("planSnapshot(");
		expect(source("packages/keel/src/domains/snapshots/publisher.ts")).toContain("planSnapshot(");
		// 扇出闸不该再有自己的一套「要不要全量」的判定变量。
		expect(source("server/snapshot-channel.ts")).not.toContain("wantsFull");
	});

	for (const row of ROWS) {
		it(`场景一致：${row.name}`, () => {
			const channel = new SnapshotChannel();
			if (row.primed) channel.push(row.primed, () => true, { force: true });
			let delivered: unknown = null;
			const kind = channel.push(
				row.push,
				(message) => {
					delivered = message;
					return row.dropped ? false : true;
				},
				row.options ?? {},
			);
			expect(kind).toBe(row.expected);

			// 决策表对同一场景给出的种类必须与闸一致（dropped 只是「交付被丢」，决策本身仍是增量）。
			const prev = row.primed ?? null;
			const sameConversation = Boolean(prev && prev.conversationId === row.push.conversationId);
			const unchanged = Boolean(
				prev && sameConversation && prev.contentKey === row.push.contentKey && prev.ids.join() === row.push.ids.join(),
			);
			const sinceUsable = Boolean(
				prev &&
				sameConversation &&
				(row.options?.since === undefined || row.options.since === prev.rev) &&
				prev.ids.length <= row.push.ids.length &&
				prev.ids.every((id, i) => row.push.ids[i] === id),
			);
			const plan = planSnapshot({
				lastEmit: { rev: prev?.rev ?? 0, at: prev ? 0 : null },
				rev: row.push.rev,
				changed: !unchanged,
				sameConversation,
				streaming: false,
				forceFull: row.options?.force === true || !sinceUsable,
				immediate: true,
				now: 0,
			});
			const planned = plan.kind === "skip" ? "skipped" : plan.kind;
			expect(planned).toBe(row.expected === "dropped" ? "delta" : row.expected);
			if (row.expected === "full") expect((delivered as { type?: string })?.type).toBe("snapshot");
			if (row.expected === "delta") expect((delivered as { type?: string })?.type).toBe("snapshot_delta");
			if (row.expected === "dropped") {
				// 交付被丢弃 = 基线停在上一帧：下一帧的增量要按**已提交的基线**切（不是从丢掉的帧切）。
				let next: unknown = null;
				expect(
					channel.push(product({ rev: row.push.rev + 1, ids: row.push.ids }), (message) => {
						next = message;
						return true;
					}),
				).toBe("delta");
				const delta = next as { baseRev?: number; appended?: Array<{ id: string }> };
				expect(delta.baseRev).toBe(row.primed?.rev);
				expect(delta.appended?.map((m) => m.id)).toEqual(["m2"]);
			}
		});
	}
});

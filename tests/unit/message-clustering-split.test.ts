import { describe, expect, it } from "vitest";
import {
	MAX_ITEM_BLOCKS,
	MAX_ITEM_CHARS,
	clusterMessages,
	singleItemId,
} from "../../web/src/features/messages/list/message-clustering.js";
import type { UiMessage } from "../../web/src/types.js";

function textBlock(chars: number): { type: "text"; text: string } {
	return { type: "text", text: "x".repeat(chars) };
}

function assistant(id: string, blocks: number, charsPerBlock = 10): UiMessage {
	return {
		id,
		role: "assistant",
		content: Array.from({ length: blocks }, () => textBlock(charsPerBlock)),
	};
}

function rangesOf(items: ReturnType<typeof clusterMessages>) {
	return items.flatMap((it) => (it.type === "single" && it.range ? [it.range] : []));
}

/**
 * #1117：一条 assistant 消息塞进整个回合的 411 个块。窗口/懒挂载都是消息粒度，
 * 于是「一条消息」成了无界渲染单元。这里钉死：块数或字符数超上限就按前缀切片——
 * 切片只依赖内容，因此追加内容不会挪动已有片的 id。
 */
describe("超长消息的渲染单元切分", () => {
	it("超过块数上限的助手消息被切成多片，区间连续且覆盖全部块", () => {
		const m = assistant("a1", 411);
		const items = clusterMessages([assistant("u0", 1), m], { mergeTurns: true });
		const ranges = rangesOf(items);
		expect(ranges.length).toBe(Math.ceil(411 / MAX_ITEM_BLOCKS));
		expect(ranges[0].start).toBe(0);
		expect(ranges.at(-1)?.end).toBe(411);
		for (let i = 1; i < ranges.length; i++) expect(ranges[i].start).toBe(ranges[i - 1].end);
		// 每片都在上限内
		for (const r of ranges) expect(r.end - r.start).toBeLessThanOrEqual(MAX_ITEM_BLOCKS);
	});

	it("字符数同样封顶（少块但超长）", () => {
		const m = assistant("a2", 5, Math.ceil(MAX_ITEM_CHARS / 2));
		const ranges = rangesOf(clusterMessages([m], { mergeTurns: true }));
		expect(ranges.length).toBeGreaterThan(1);
		for (const r of ranges) expect(r.end - r.start).toBeLessThan(5);
	});

	it("追加内容后已有片的 id 不变（append-only 前缀）", () => {
		const before = clusterMessages([assistant("a3", 100)], { mergeTurns: true });
		const beforeIds = before.flatMap((it) => (it.type === "single" ? [singleItemId(it)] : []));
		const after = clusterMessages([assistant("a3", 140)], { mergeTurns: true });
		const afterIds = after.flatMap((it) => (it.type === "single" ? [singleItemId(it)] : []));
		// 已有的片（除最后一片会长大）全部保持原 id
		expect(afterIds.slice(0, beforeIds.length - 1)).toEqual(beforeIds.slice(0, -1));
	});

	it("用户消息与短消息不切（身份与编辑语义不动）", () => {
		const user: UiMessage = { id: "u1", role: "user", content: Array.from({ length: 200 }, () => textBlock(5)) };
		const short = assistant("a4", 3);
		const items = clusterMessages([user, short], { mergeTurns: false });
		expect(rangesOf(items)).toEqual([]);
		expect(items.map((it) => (it.type === "single" ? it.message.id : it.id))).toEqual(["u1", "a4"]);
	});

	it("安静/导出/搜索场景可整条保留（不切）", () => {
		const items = clusterMessages([assistant("a5", 411)], { mergeTurns: true, splitOversized: false });
		expect(rangesOf(items)).toEqual([]);
	});

	it("切出来的片不会并进簇（否则整簇又变成无界单元）", () => {
		const items = clusterMessages([assistant("a6", 411), assistant("a7", 2)], { mergeTurns: true });
		for (const it of items) {
			if (it.type !== "tool_cluster") continue;
			for (const m of it.messages) expect(m.content.length).toBeLessThanOrEqual(MAX_ITEM_BLOCKS);
		}
		expect(rangesOf(items).length).toBeGreaterThan(1);
	});

	it("片自带估算高度（内容决定，可复现）", () => {
		const items = clusterMessages([assistant("a8", 90)], { mergeTurns: true });
		const est = items.flatMap((it) => (it.type === "single" && it.estimatePx ? [it.estimatePx] : []));
		expect(est.length).toBe(items.length);
		const again = clusterMessages([assistant("a8", 90)], { mergeTurns: true });
		expect(again.flatMap((it) => (it.type === "single" && it.estimatePx ? [it.estimatePx] : []))).toEqual(est);
	});

	it("渲染单元 id = 消息 id（未切）或 消息 id#起点（已切）", () => {
		const items = clusterMessages([assistant("a9", 80)], { mergeTurns: true });
		const ids = items.flatMap((it) => (it.type === "single" ? [singleItemId(it)] : []));
		expect(ids[0]).toBe("a9");
		expect(ids[1]).toBe(`a9#${MAX_ITEM_BLOCKS}`);
	});
});

import { describe, expect, it } from "vitest";
import type { SessionTreeEntry } from "../../../../../shared/protocol.js";
import type { TurnEntry } from "../../contracts/turns.js";
import { buildSessionTree, effectiveLeafId } from "./session-tree-model.js";

function entry(id: string, parentId: string | null, extra: Partial<TurnEntry> = {}): TurnEntry {
	return { id, parentId, type: "message", ...extra };
}

function message(id: string, parentId: string | null, role: string, content: unknown): TurnEntry {
	return entry(id, parentId, { message: { role, content } });
}

/** u1 → a1 → { t1, u2 → c1 → u3 }；u3 是叶（压缩之后）。 */
function transcript(): TurnEntry[] {
	return [
		message("u1", null, "user", "帮我看看这个 bug"),
		message("a1", "u1", "assistant", [{ type: "text", text: "我先看一下 file-save.ts" }]),
		message("t1", "a1", "toolResult", [{ type: "text", text: "read ok" }]),
		message("u2", "a1", "user", "顺便加上大小限制"),
		entry("c1", "u2", { type: "compaction", summary: "上下文已压缩（12 条 → 摘要）" }),
		message("u3", "c1", "user", "再加个进度回调"),
	];
}

function find(nodes: readonly SessionTreeEntry[], id: string): SessionTreeEntry | undefined {
	for (const node of nodes) {
		if (node.id === id) return node;
		const hit = find(node.children, id);
		if (hit) return hit;
	}
	return undefined;
}

describe("buildSessionTree", () => {
	it("默认过滤：留下对话节点与压缩条目，被隐藏的后代计进 hidden", () => {
		const roots = buildSessionTree({ entries: transcript(), leafId: "u3", filter: "default" });
		expect(roots.map((n) => n.id)).toEqual(["u1"]);
		const a1 = find(roots, "a1");
		expect(a1?.children.map((n) => n.id)).toEqual(["u2"]);
		expect(a1?.hidden).toBe(1); // t1（toolResult）
		expect(find(roots, "t1")).toBeUndefined();
	});

	it("压缩条目是普通节点：它之前的节点仍在树里，且都在活动路径上", () => {
		const roots = buildSessionTree({ entries: transcript(), leafId: "u3", filter: "default" });
		const c1 = find(roots, "c1");
		expect(c1?.kind).toBe("compaction");
		expect(c1?.preview).toBe("上下文已压缩（12 条 → 摘要）");
		expect(c1?.active).toBe(true);
		// 压缩之前的 user 节点仍然可见、可选（issue #1231 的「跳到压缩之前」）
		expect(find(roots, "u1")?.active).toBe(true);
		expect(find(roots, "u2")?.active).toBe(true);
		expect(find(roots, "u3")?.active).toBe(true);
	});

	it("非活动分支的节点 active=false", () => {
		const entries = [...transcript(), message("u2b", "a1", "user", "只加限制，别的别动")];
		const roots = buildSessionTree({ entries, leafId: "u3", filter: "default" });
		expect(find(roots, "u2b")?.active).toBe(false);
		expect(find(roots, "u2b")?.hidden).toBe(0);
	});

	it("全部过滤：toolResult 等状态条目也成节点", () => {
		const roots = buildSessionTree({ entries: transcript(), leafId: "u3", filter: "all" });
		expect(find(roots, "t1")?.kind).toBe("message");
		expect(find(roots, "t1")?.role).toBe("toolResult");
		expect(find(roots, "a1")?.hidden).toBe(0);
	});

	it("仅提问：只剩 user 消息，中间节点被折叠并把可见后代提上来", () => {
		const roots = buildSessionTree({ entries: transcript(), leafId: "u3", filter: "user" });
		expect(roots.map((n) => n.id)).toEqual(["u1"]);
		const u1 = find(roots, "u1");
		expect(u1?.children.map((n) => n.id)).toEqual(["u2"]);
		expect(u1?.hidden).toBe(2); // a1 + t1
		expect(find(roots, "u2")?.children.map((n) => n.id)).toEqual(["u3"]);
		expect(find(roots, "u2")?.hidden).toBe(1); // c1
	});

	it("fillsEditor 只在 user 消息与自定义消息上为真", () => {
		const entries: TurnEntry[] = [
			message("u1", null, "user", "提问"),
			message("a1", "u1", "assistant", "回答"),
			entry("cm", "a1", { type: "custom_message", content: "扩展注入", display: true }),
		];
		const roots = buildSessionTree({ entries, leafId: "cm", filter: "default" });
		expect(find(roots, "u1")?.fillsEditor).toBe(true);
		expect(find(roots, "a1")?.fillsEditor).toBe(false);
		expect(find(roots, "cm")?.fillsEditor).toBe(true);
	});

	it("自定义条目默认只在 display=true 时可见", () => {
		const entries: TurnEntry[] = [
			message("u1", null, "user", "提问"),
			entry("x1", "u1", { type: "custom", customType: "keel/reask" }),
			entry("x2", "u1", { type: "custom", customType: "keel/note", display: true }),
		];
		const roots = buildSessionTree({ entries, leafId: "u1", filter: "default" });
		expect(find(roots, "x1")).toBeUndefined();
		expect(find(roots, "x2")?.preview).toBe("keel/note");
		expect(find(roots, "u1")?.hidden).toBe(1);
	});

	it("标签从 label 条目解析：后来覆盖先前，空标签即清除；label 条目自己不成节点", () => {
		const entries: TurnEntry[] = [
			message("u1", null, "user", "提问"),
			entry("l1", "u1", { type: "label", targetId: "u1", label: "旧名字" }),
			entry("l2", "u1", { type: "label", targetId: "u1", label: "新名字" }),
			entry("l3", "u1", { type: "label", targetId: "u1" }),
		];
		const roots = buildSessionTree({ entries, leafId: "u1", filter: "all" });
		expect(roots.map((n) => n.id)).toEqual(["u1"]);
		expect(roots[0]?.label).toBeUndefined();
	});

	it("预览压成单行并截断；块数组取文本块", () => {
		const long = `${"很长的一句话".repeat(40)}`;
		const entries: TurnEntry[] = [
			message("u1", null, "user", long),
			message("a1", "u1", "assistant", [
				{ type: "thinking", thinking: "不该出现" },
				{ type: "text", text: "第一段\n第二段" },
			]),
		];
		const roots = buildSessionTree({ entries, leafId: "a1", filter: "default" });
		expect(roots[0]?.preview.length).toBeLessThanOrEqual(120);
		expect(roots[0]?.preview.endsWith("…")).toBe(true);
		expect(find(roots, "a1")?.preview).toBe("第一段 第二段");
	});

	it("父条目缺失的孤儿节点当根；时间戳透传", () => {
		const entries: TurnEntry[] = [
			message("u1", "gone", "user", "孤儿"),
			{ ...message("u2", "u1", "assistant", "接上"), timestamp: 1_700_000_000_000 },
		];
		const roots = buildSessionTree({ entries, leafId: "u2", filter: "default" });
		expect(roots.map((n) => n.id)).toEqual(["u1"]);
		expect(roots[0]?.timestamp).toBeUndefined();
		expect(find(roots, "u2")?.timestamp).toBe(1_700_000_000_000);
	});

	it("abandons：跳过去会弃掉多少条（旧叶 → 与目标的公共祖先之间）", () => {
		const roots = buildSessionTree({ entries: transcript(), leafId: "u3", filter: "default" });
		// 叶链 u1 → a1 → u2 → c1 → u3（5 条）
		expect(find(roots, "u1")?.abandons).toBe(5); // 目标在根之前：整条叶链都要总结
		expect(find(roots, "u2")?.abandons).toBe(3); // newLeaf = a1：弃 u2 / c1 / u3
		expect(find(roots, "c1")?.abandons).toBe(1); // 只弃 u3
		expect(find(roots, "u3")?.abandons).toBe(1); // 选中当前叶的 user 消息：只弃它自己
	});

	it("effectiveLeafId：叶指针停在 label 元数据上时往上找到真节点", () => {
		const entries: TurnEntry[] = [
			message("u1", null, "user", "提问"),
			entry("l1", "u1", { type: "label", targetId: "u1", label: "重要" }),
		];
		expect(effectiveLeafId(entries, "l1")).toBe("u1");
		expect(effectiveLeafId(entries, "u1")).toBe("u1");
		expect(effectiveLeafId(entries, null)).toBeNull();
		expect(effectiveLeafId(entries, "gone")).toBeNull();
	});

	it("只调工具没正文的消息：tools 抓出工具名（去重、封顶 3 个），预览留空由界面兜底", () => {
		const entries: TurnEntry[] = [
			message("u1", null, "user", "跑一下测试"),
			entry("a1", "u1", {
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "先想想" },
						{ type: "toolCall", name: "bash" },
						{ type: "toolCall", name: "read" },
						{ type: "toolCall", name: "bash" },
						{ type: "toolCall", name: "edit" },
						{ type: "toolCall", name: "grep" },
					],
				},
			}),
		];
		const roots = buildSessionTree({ entries, leafId: "a1", filter: "default" });
		const a1 = find(roots, "a1");
		expect(a1?.preview).toBe("");
		expect(a1?.tools).toEqual(["bash", "read", "edit"]);
		expect(find(roots, "u1")?.tools).toBeUndefined();
	});

	it("空转录得到空森林", () => {
		expect(buildSessionTree({ entries: [], leafId: null, filter: "default" })).toEqual([]);
	});
});

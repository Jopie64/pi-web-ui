import { describe, expect, it } from "vitest";
import type { UiMessage } from "./protocol.js";
import {
	buildHandoffBrief,
	decisionsFrom,
	handoffFidelityNotice,
	messageText,
	renderHandoffPrompt,
	touchedFiles,
} from "./handoff.js";

function msg(role: "user" | "assistant", blocks: unknown[]): UiMessage {
	return { id: `${role}-${Math.random()}`, role, content: blocks, timestamp: 0 } as unknown as UiMessage;
}
const text = (t: string) => ({ type: "text", text: t });
const call = (args: object) => ({ type: "toolCall", name: "edit", argumentsText: JSON.stringify(args) });

describe("handoff", () => {
	it("messageText 只取文本块", () => {
		expect(messageText(msg("assistant", [text("a"), { type: "thinking", thinking: "x" }, text("b")]))).toBe("a\nb");
		expect(messageText(msg("assistant", [{ type: "thinking", thinking: "x" }]))).toBe("");
	});

	it("touchedFiles 去重、只认 path/file/filename/target、上限 20", () => {
		const messages = [
			msg("assistant", [call({ path: "a.ts" }), call({ file: "b.ts" }), call({ path: "a.ts", other: "c.ts" })]),
		];
		expect(touchedFiles(messages)).toEqual(["a.ts", "b.ts"]);
		const many = Array.from({ length: 25 }, (_, i) => call({ path: `f${i}.ts` }));
		expect(touchedFiles([msg("assistant", many)])).toHaveLength(20);
	});

	it("decisionsFrom 只收用户消息里的约束短句，最多 5 条", () => {
		const messages = [
			msg("user", [text("不要用 any。只用 shared 的工具。")]),
			msg("assistant", [text("must not count")]),
			msg("user", [text("这是一句普通的话")]),
			msg("user", [text("必须跑 typecheck")]),
		];
		expect(decisionsFrom(messages)).toEqual(["不要用 any", "只用 shared 的工具", "必须跑 typecheck"]);
	});

	it("buildHandoffBrief 从消息与计划推导字段，并裁剪", () => {
		const brief = buildHandoffBrief({
			conversation: {
				id: "c1",
				title: "T",
				engine: "dsh",
				messages: [
					msg("user", [text("u".repeat(500))]),
					msg("assistant", [call({ path: "x.ts" })]),
					msg("user", [text("第二轮")]),
				],
			},
			planSteps: [
				{ text: "第一步", status: "done" },
				{ text: "第二步", status: "in_progress" },
				{ text: "第三步", status: "pending" },
			],
			recentTurnLimit: 2,
			maxTurnChars: 80,
			summary: "  ",
		});
		expect(brief.from).toEqual({ conversationId: "c1", engine: "dsh", title: "T" });
		expect(brief.goal.endsWith("…")).toBe(true);
		expect(brief.done).toEqual(["第一步"]);
		expect(brief.inProgress).toBe("第二步");
		expect(brief.nextSteps).toEqual(["第二步", "第三步"]);
		expect(brief.files).toEqual(["x.ts"]);
		// 最近 2 条里，assistant 那条只有工具调用（无文本）被跳过，只剩用户那条。
		expect(brief.recentTurns).toEqual([{ role: "user", text: "第二轮" }]);
		expect(brief).not.toHaveProperty("summary");
	});

	it("renderHandoffPrompt 中英两版都带任务目标与「别让我重述背景」", () => {
		const brief = buildHandoffBrief({
			conversation: { id: "c", title: "T", engine: "pi", messages: [msg("user", [text("目标")])] },
		});
		const zh = renderHandoffPrompt(brief, "zh");
		const en = renderHandoffPrompt(brief, "en");
		expect(zh).toContain("不要要求我重复背景");
		expect(zh).toContain("目标");
		expect(en).toContain("do not ask me to restate the background");
		expect(en).toContain("Goal");
	});

	it("保真度说明不为空", () => {
		expect(handoffFidelityNotice("zh")).not.toBe("");
		expect(handoffFidelityNotice("en")).not.toBe("");
	});
});

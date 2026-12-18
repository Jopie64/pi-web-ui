import { describe, expect, it, vi } from "vitest";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
	buildRecapTranscript,
	generateRecap,
	parseRecapOutput,
	parseRecapRequest,
	sanitizeRecapLine,
	RECAP_MAX_SEGMENT_CHARS,
} from "../../server/recap.js";

const messages = (rows: Array<["user" | "assistant", string]>) => rows.map(([role, content]) => ({ role, content }));

describe("recap request", () => {
	it("接受 conversationId 或 sessionFile，并要求 provider/id 模型", () => {
		expect(parseRecapRequest({ conversationId: "conv-1", model: "openai/gpt-5" })).toEqual({
			conversationId: "conv-1",
			model: "openai/gpt-5",
		});
		expect(parseRecapRequest({ sessionFile: "/tmp/a.jsonl", model: "x/y", clientId: "c1" })).toMatchObject({
			sessionFile: "/tmp/a.jsonl",
			clientId: "c1",
		});
		expect(() => parseRecapRequest({ model: "openai/gpt-5" })).toThrow(/conversationId or sessionFile/);
		expect(() => parseRecapRequest({ conversationId: "c", model: "no-slash" })).toThrow(/provider\/id/);
		expect(() => parseRecapRequest({ conversationId: "c", model: "a/b", extra: 1 })).toThrow(/Unexpected/);
		expect(() => parseRecapRequest({ conversationId: "", model: "a/b" })).toThrow(/Invalid conversationId/);
		expect(() => parseRecapRequest(null)).toThrow();
	});

	it("剥掉换行与控制字符合并空白，超长截断", () => {
		expect(sanitizeRecapLine("目标：\n整理  这段\r\n对话", 60)).toBe("目标： 整理 这段 对话");
		expect(sanitizeRecapLine("a\u0000b\u200bc", 60)).toBe("a b c");
		const long = sanitizeRecapLine("字".repeat(200), 20);
		expect(long).toHaveLength(20);
		expect(long.endsWith("…")).toBe(true);
	});
});

describe("recap transcript", () => {
	it("首条用户消息当目标、尾部轮次当现状，并统计用户轮数", () => {
		const snapshot = {
			name: "recap 设计",
			messages: messages([
				["user", "给 keel 加一个默认关闭的会话 recap"],
				["assistant", "先确认三条：默认关闭、显式模型、独立侧查询。"],
				["user", "那移动端放哪？"],
				["assistant", "底部 sheet。"],
			]),
		};
		const { transcript, turns } = buildRecapTranscript(snapshot);
		expect(turns).toBe(2);
		expect(transcript).toContain("Opening request: 给 keel 加一个默认关闭的会话 recap");
		expect(transcript).toContain("User: 那移动端放哪？");
		expect(transcript).toContain("Assistant: 底部 sheet。");
		expect(transcript.indexOf("User: 那移动端放哪？")).toBeLessThan(transcript.indexOf("Assistant: 底部 sheet。"));
	});

	it("超出预算时从尾部往前收，但不丢掉最近一轮", () => {
		const snapshot = {
			name: "long",
			messages: messages(Array.from({ length: 40 }, (_, i) => ["user", `${i}: ${"x".repeat(400)}`] as const)),
		};
		const { transcript, turns } = buildRecapTranscript(snapshot as never);
		expect(turns).toBe(40);
		expect(transcript).toContain("39:");
		expect(transcript.length).toBeLessThan(7_000);
	});
});

describe("recap output", () => {
	it("解析三段 JSON（容忍代码围栏与前后闲聊）", () => {
		const raw = '```json\n{"goal":"做 recap","now":"定了方案 B","next":"落地接口"}\n```';
		expect(parseRecapOutput(raw)).toEqual({
			text: "做 recap 定了方案 B",
			segments: { goal: "做 recap", now: "定了方案 B", next: "落地接口" },
		});
	});

	it("缺 goal/now 时退回整段单行文本", () => {
		const out = parseRecapOutput('{"goal":"只有目标"}');
		expect(out.segments).toBeNull();
		expect(out.text).toBe('{"goal":"只有目标"}');
	});

	it("next 为 - 时按未知处理", () => {
		expect(parseRecapOutput('{"goal":"g","now":"n","next":"-"}' as string).segments).toEqual({
			goal: "g",
			now: "n",
			next: "",
		});
	});

	it("纯文本走单行并截断，空回执报错", () => {
		const out = parseRecapOutput("正在做 recap\n下一步：提 PR");
		expect(out.segments).toBeNull();
		expect(out.text).toBe("正在做 recap 下一步：提 PR");
		expect(() => parseRecapOutput("\n\n")).toThrow(/no text/);
	});

	it("每段都过长度闸", () => {
		const raw = JSON.stringify({ goal: "g".repeat(400), now: "n".repeat(400), next: "x" });
		const out = parseRecapOutput(raw);
		expect(out.segments?.goal.length).toBe(RECAP_MAX_SEGMENT_CHARS);
		expect(out.segments?.now.length).toBe(RECAP_MAX_SEGMENT_CHARS);
	});
});

describe("recap cache staleness", () => {
	it("revision 不同即过期；无缓存也算过期", async () => {
		const { recapIsStale } = await import("../../web/src/recap.js");
		const entry = { text: "x", segments: null, model: "a/b", at: 1, revision: 7 };
		expect(recapIsStale(null, 7)).toBe(true);
		expect(recapIsStale(entry, 7)).toBe(false);
		expect(recapIsStale(entry, 8)).toBe(true);
	});

	it("租约窗口内只放一个标签页生成", async () => {
		const store = new Map<string, string>();
		vi.stubGlobal("localStorage", {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => store.set(key, value),
			removeItem: (key: string) => store.delete(key),
		});
		const { claimRecapLease, RECAP_LEASE_MS } = await import("../../web/src/recap.js");
		const now = 1_000_000;
		expect(claimRecapLease("conv", now)).toBe(true);
		expect(claimRecapLease("conv", now + 1_000)).toBe(false);
		expect(claimRecapLease("conv", now + RECAP_LEASE_MS + 1)).toBe(true);
		expect(claimRecapLease("other", now + 2_000)).toBe(true);
		vi.unstubAllGlobals();
	});
});

describe("recap 生成（假 runtime）", () => {
	const snapshot = {
		name: "recap",
		path: "/sessions/conv.jsonl",
		messages: messages([
			["user", "做 recap"],
			["assistant", "好"],
		]),
	};
	const reply = (text: string, stopReason = "stop") => ({
		stopReason,
		content: [{ type: "text", text }],
		errorMessage: "",
	});
	const runtimeWith = (result: unknown, hasModel = true) =>
		({
			getModel: (provider: string, id: string) =>
				hasModel ? { provider, id, api: "openai-completions", input: ["text"] } : undefined,
			completeSimple: vi.fn(async () => result),
		}) as unknown as ModelRuntime & { completeSimple: ReturnType<typeof vi.fn> };

	it("返回三段 + canonical key + 轮数，并复用会话级 provider session", async () => {
		const runtime = runtimeWith(reply('{"goal":"做 recap","now":"定方案","next":"写代码"}'));
		const result = await generateRecap(
			{ conversationId: "conv-1", clientId: "c1", model: "mock/gpt" },
			runtime,
			snapshot,
			new AbortController().signal,
		);
		expect(result).toMatchObject({
			text: "做 recap 定方案",
			segments: { goal: "做 recap", now: "定方案", next: "写代码" },
			model: "mock/gpt",
			key: "/sessions/conv.jsonl",
			turns: 1,
		});
		const [, context, options] = runtime.completeSimple.mock.calls[0]!;
		expect(
			(context as { messages: Array<{ content: Array<{ text: string }> }> }).messages[0]!.content[0]!.text,
		).toContain("User: 做 recap");
		expect((options as { sessionId: string }).sessionId).toMatch(/^pi-web-/);
	});

	it("模型不存在直接 400，不回落 first-available", async () => {
		const runtime = runtimeWith(reply("x"), false);
		await expect(
			generateRecap({ conversationId: "c", model: "mock/gpt" }, runtime, snapshot, new AbortController().signal),
		).rejects.toMatchObject({ status: 400 });
		expect(runtime.completeSimple).not.toHaveBeenCalled();
	});

	it("模型报错转 502", async () => {
		const runtime = runtimeWith(reply("", "error"));
		await expect(
			generateRecap({ conversationId: "c", model: "mock/gpt" }, runtime, snapshot, new AbortController().signal),
		).rejects.toMatchObject({ status: 502 });
	});
});

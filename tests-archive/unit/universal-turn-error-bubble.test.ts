/**
 * 回合以错误收尾时，对话里必须**留得下**一条 assistant 错误气泡（`stopReason: "error"` +
 * `errorMessage` + `errorInfo`），并与 pi 引擎同一形状、同一份分类单源。
 *
 * 为什么守：以前 universal（keel / ACP）这条路 `onError` 只发一条瞬态 notice 就 finalize，
 * 对话存档停在最后一条 toolResult —— 刷新后就是「静默停止」，用户看不到任何原因。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UniversalSession } from "../../server/universal/universal-session.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import type { ServerMessage } from "../../shared/protocol.js";

let dataDir: string;
let store: UniversalSessionStore;

beforeEach(() => {
	dataDir = mkdtempSync(join(tmpdir(), "pi-turn-error-bubble-"));
	store = new UniversalSessionStore(dataDir);
});

afterEach(() => {
	try {
		rmSync(dataDir, { recursive: true, force: true });
	} catch {}
});

function sessionWith(behaviour: (sink: any) => void): { session: UniversalSession; emitted: ServerMessage[] } {
	const emitted: ServerMessage[] = [];
	const driver = {
		id: "mock",
		name: "Mock Driver",
		createSession: async () => "sess-1",
		resumeSession: async () => {},
		getActiveSessionId: () => "sess-1",
		sendPrompt: async (_prompt: string, _attachments: unknown, sink: any) => behaviour(sink),
		abort: async () => {},
		dispose: () => {},
	} as any;
	const session = new UniversalSession({
		clientId: "error-bubble-client",
		cwd: process.cwd(),
		agentDir: dataDir,
		send: (msg) => emitted.push(msg),
		store,
		driver,
	});
	return { session, emitted };
}

describe("回合错误气泡（universal / keel 路径）", () => {
	it("驱动报错收尾：对话里留一条带分类投影的 assistant 错误气泡，并且落盘", async () => {
		const { session } = sessionWith((sink) => {
			sink.onError('429: {"type":"server_error","message":"The inference service is overloaded."}');
		});
		await session.prompt("继续");

		const conv = session.heldConversations()[0]!;
		const errorBubble = conv.messages.find((m) => m.role === "assistant" && m.stopReason === "error");
		expect(errorBubble).toBeTruthy();
		expect(errorBubble!.errorMessage).toContain("429");
		expect(errorBubble!.errorInfo?.status).toBe(429);
		expect(errorBubble!.errorInfo?.kind).toBeTruthy();
		expect(errorBubble!.errorInfo?.summary).toContain("inference service is overloaded");
		// 没重试过就不该凭空写「已重试 N 次」。
		expect(errorBubble!.errorInfo?.retries).toBeUndefined();

		await store.flush();
		const reloaded = store.loadConversation(process.cwd(), conv.id)!;
		const persisted = reloaded.messages.find((m) => m.role === "assistant" && m.stopReason === "error");
		expect(persisted?.errorInfo?.status).toBe(429);
	});

	it("重试过再失败：气泡带上收尾时固定下来的重试次数", async () => {
		const { session } = sessionWith((sink) => {
			sink.onRetry({ attempt: 1, maxRetries: 6, delayMs: 500, errorMessage: "429: overloaded" });
			sink.onRetry({ attempt: 2, maxRetries: 6, delayMs: 1000, errorMessage: "429: overloaded" });
			sink.onError("429: overloaded");
		});
		await session.prompt("继续");

		const conv = session.heldConversations()[0]!;
		const errorBubble = conv.messages.find((m) => m.role === "assistant" && m.stopReason === "error");
		expect(errorBubble?.errorInfo?.retries).toEqual({ attempt: 2, maxAttempts: 6 });
	});

	it("本步吐过正文后再失败：错误气泡排在已吐内容后面，且不冒领前几步的重试次数", async () => {
		const { session } = sessionWith((sink) => {
			sink.onRetry({ attempt: 1, maxRetries: 6, delayMs: 500, errorMessage: "429: overloaded" });
			sink.onTextDelta("half an answer");
			sink.onError("400: bad request");
		});
		await session.prompt("继续");

		const conv = session.heldConversations()[0]!;
		// 已吐的正文不能被贴上 stopReason=error（否则其中的 toolCall 会变成永远补不上的孤儿）。
		const partial = conv.messages.find((m) => m.role === "assistant" && m.content.length > 0);
		expect(partial?.stopReason).toBeUndefined();
		expect(partial?.content.some((b) => b.type === "text" && b.text === "half an answer")).toBe(true);
		const errorBubbles = conv.messages.filter((m) => m.role === "assistant" && m.stopReason === "error");
		expect(errorBubbles).toHaveLength(1);
		expect(conv.messages.indexOf(errorBubbles[0]!)).toBeGreaterThan(conv.messages.indexOf(partial!));
		expect(errorBubbles[0]!.errorInfo?.status).toBe(400);
		expect(errorBubbles[0]!.errorInfo?.retries).toBeUndefined();
	});

	it("正常收尾不会多出错误气泡", async () => {
		const { session } = sessionWith((sink) => {
			sink.onTextDelta("all good");
			sink.onTurnComplete({});
		});
		await session.prompt("继续");

		const conv = session.heldConversations()[0]!;
		expect(conv.messages.some((m) => m.role === "assistant" && m.errorMessage)).toBe(false);
	});
});

import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	BaseAgentDriver,
	UniversalSession,
	UniversalSessionStore,
	type AgentCapabilities,
	type AgentEventSink,
} from "../../server/universal/index.js";
import { messageDeletionTargetsIn } from "../../server/universal/transcript-edits.js";
import type { PromptAttachment, ServerMessage, UiMessage } from "../../shared/protocol.js";

class StubHistoryDriver extends BaseAgentDriver {
	readonly id = "stub-acp";
	readonly name = "StubACP";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: true,
		supportsHistoryEdit: true,
		supportsModelSwitch: false,
		supportsThinkingLevels: false,
		supportsAskUser: false,
	};
	sessionId = "";
	nextSeq = 1;
	forkReturns = "";
	prompts: Array<{ prompt: string; resumedSessionId: string }> = [];

	async createSession(): Promise<string> {
		this.sessionId = "";
		return "";
	}

	async resumeSession(sessionId: string): Promise<void> {
		this.sessionId = sessionId;
	}

	override async forkSession(_sessionId: string): Promise<string> {
		return this.forkReturns;
	}

	async sendPrompt(prompt: string, _attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		const resumed = this.sessionId;
		if (!this.sessionId) {
			this.sessionId = `drv-sess-${this.nextSeq++}`;
			sink.onSessionStarted?.(this.sessionId);
		}
		this.prompts.push({ prompt, resumedSessionId: resumed });
		sink.onTextDelta(`reply:${prompt.split("\n").pop()}`);
		sink.onTurnComplete();
	}

	async abort(): Promise<void> {}
	dispose(): void {}
}

const tempDirs: string[] = [];
// Windows 上会话/存储的文件句柄释放有延迟：直接 rmSync 会 EPERM，按仓库惯例带重试。
afterEach(async () => {
	while (tempDirs.length > 0) {
		await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

function createSession(forkReturns = "") {
	const dir = mkdtempSync(join(tmpdir(), "pi-universal-history-"));
	tempDirs.push(dir);
	const drivers: StubHistoryDriver[] = [];
	const makeDriver = (cwd: string) => {
		const drv = new StubHistoryDriver(cwd);
		drv.forkReturns = forkReturns;
		drivers.push(drv);
		return drv;
	};
	const store = new UniversalSessionStore(dir, "agy");
	const driver = makeDriver(dir);
	const sent: ServerMessage[] = [];
	const session = new UniversalSession({
		clientId: "test-client",
		cwd: dir,
		dataDir: dir,
		send: (msg) => sent.push(msg),
		store,
		driver,
		driverFactory: makeDriver,
		engine: "agy",
	});
	return { session, drivers, dir, sent };
}

describe("UniversalSession history operations (fork / rollback / retry / edit)", () => {
	it("rebuilds context into a fresh engine session after rollback", async () => {
		const { session, drivers } = createSession();
		await session.prompt("turn one");
		await session.prompt("turn two");
		const messages = (session as any).activeConv.messages;
		const secondUser = messages.filter((m: any) => m.role === "user")[1];

		await session.rollbackSession(secondUser.id);
		expect((session as any).activeConv.driverSessionId).toBeUndefined();
		expect((session as any).activeConv.pendingContextRebuild).toBe(true);

		await session.prompt("turn two revised");
		const lastCall = drivers[0]!.prompts.at(-1)!;
		expect(lastCall.resumedSessionId).toBe("");
		expect(lastCall.prompt).toContain("Previous conversation context:");
		expect(lastCall.prompt).toContain("[user] turn one");
		expect(lastCall.prompt).not.toContain("turn two\n");
		expect(lastCall.prompt).toContain("turn two revised");
		session.dispose();
	});

	it("falls back to context-rebuilt branching when driver forkSession returns empty string", async () => {
		const { session, drivers } = createSession("");
		await session.prompt("base question");
		const firstAssistant = (session as any).activeConv.messages.find((m: any) => m.role === "assistant");

		await session.forkSession(firstAssistant.id, "at");
		expect((session as any).activeConv.driverSessionId).toBeUndefined();
		expect((session as any).activeConv.pendingContextRebuild).toBe(true);

		await session.prompt("branch follow up");
		const forkDriver = drivers.at(-1)!;
		const call = forkDriver.prompts.at(-1)!;
		expect(call.resumedSessionId).toBe("");
		expect(call.prompt).toContain("Previous conversation context:");
		expect(call.prompt).toContain("[user] base question");
		expect(call.prompt).toContain("branch follow up");
		session.dispose();
	});

	it("uses native forkSession id on tail fork and rebuilds context on mid-history fork", async () => {
		const { session, drivers } = createSession("native-forked-id");
		await session.prompt("q1");
		await session.prompt("q2");
		const msgs = (session as any).activeConv.messages;
		const tailMsg = msgs.at(-1);
		const firstAssistant = msgs.find((m: any) => m.role === "assistant");

		// Tail fork uses native forked session id
		await session.forkSession(tailMsg.id, "at");
		expect((session as any).activeConv.driverSessionId).toBe("native-forked-id");
		expect((session as any).activeConv.pendingContextRebuild).toBeFalsy();

		// Mid-history fork must NOT reuse tail fork; it rebuilds context instead
		await session.forkSession(firstAssistant.id, "at");
		expect((session as any).activeConv.driverSessionId).toBeUndefined();
		expect((session as any).activeConv.pendingContextRebuild).toBe(true);
		await session.prompt("from middle");
		const midDriver = drivers.at(-1)!;
		expect(midDriver.prompts.at(-1)!.prompt).toContain("[user] q1");
		expect(midDriver.prompts.at(-1)!.prompt).not.toContain("[user] q2");
		session.dispose();
	});

	it("retryLast truncates the last turn cleanly instead of duplicating user messages", async () => {
		const { session, drivers } = createSession();
		await session.prompt("first");
		await session.prompt("second");
		await session.retryLast();

		const userMessages = (session as any).activeConv.messages.filter((m: any) => m.role === "user");
		expect(userMessages).toHaveLength(2);
		const retryCall = drivers[0]!.prompts.at(-1)!;
		expect(retryCall.resumedSessionId).toBe("");
		expect(retryCall.prompt).toContain("[user] first");
		expect(retryCall.prompt).toContain("second");
		session.dispose();
	});
});

describe("messageDeletionTargetsIn（与 pi 条目树 messageDeletionTargets 同语义）", () => {
	const msg = (id: string, role: string, extra: Partial<UiMessage> = {}): UiMessage => ({
		id,
		role,
		content: [{ type: "text", text: id }],
		...extra,
	});

	it("删用户消息：前后紧邻的附件卡一起摘，隔一条就停", () => {
		const messages = [
			msg("u-0", "user"),
			msg("file-0", "custom", { customType: "file" }),
			msg("u-1", "user"),
			msg("file-1", "custom", { customType: "file" }),
			msg("file-2", "custom", { customType: "file" }),
			msg("a-1", "assistant"),
		];
		expect(messageDeletionTargetsIn(messages, "u-1").sort()).toEqual(["file-0", "file-1", "file-2", "u-1"]);
		// 非附件卡的 custom 行（如后台任务完成卡）不是旁注，不跟着走。
		const withOtherCustom = [msg("u-2", "user"), msg("bg-1", "custom", { customType: "background-job-done" })];
		expect(withOtherCustom.length).toBe(2);
	});

	it("删助手消息：带上它工具调用留下的 toolResult，别人的不动", () => {
		const messages: UiMessage[] = [
			msg("u-0", "user"),
			{
				id: "a-1",
				role: "assistant",
				content: [
					{ type: "text", text: "调工具" },
					{ type: "toolCall", id: "call-1", name: "bash", arguments: {} } as never,
				],
			},
			msg("tr-1", "toolResult", { toolCallId: "call-1" }),
			msg("tr-2", "toolResult", { toolCallId: "call-other" }),
		];
		expect(messageDeletionTargetsIn(messages, "a-1").sort()).toEqual(["a-1", "tr-1"]);
	});

	it("只认用户与助手消息：找不到 / 角色不对都拒绝，文案与 pi 同一份", () => {
		const messages = [msg("u-0", "user"), msg("tr-1", "toolResult")];
		expect(() => messageDeletionTargetsIn(messages, "ghost")).toThrow("Message not found");
		expect(() => messageDeletionTargetsIn(messages, "tr-1")).toThrow("Message is no longer available for deletion");
	});
});

describe("deleteMessage（通用引擎：本地转录重算 + 下一轮重建上下文）", () => {
	const noticesOf = (sent: ServerMessage[]) =>
		sent.filter((msg) => msg.type === "notice").map((msg) => ({ level: msg.level, text: msg.text }));

	it("删用户消息：转录摘掉它、清驱动会话，下一轮按剩下的重建，落盘的也没有它", async () => {
		const { session, drivers, dir } = createSession();
		await session.prompt("q1");
		await session.prompt("q2");
		const conv = (session as any).activeConv;
		const firstUser = conv.messages.find((m: any) => m.role === "user");

		await session.deleteMessage(firstUser.id);

		expect(conv.messages.some((m: any) => m.id === firstUser.id)).toBe(false);
		expect(conv.driverSessionId).toBeUndefined();
		expect(conv.pendingContextRebuild).toBe(true);

		await session.prompt("q3");
		const call = drivers[0]!.prompts.at(-1)!;
		expect(call.resumedSessionId).toBe("");
		expect(call.prompt).toContain("[user] q2");
		expect(call.prompt).not.toContain("[user] q1");

		const saved = new UniversalSessionStore(dir, "agy").loadConversation(dir, conv.id);
		expect(saved!.messages.some((m) => m.id === firstUser.id)).toBe(false);
		session.dispose();
	});

	it("生成中拒绝删除：转录一个字都不动，回一条 error notice", async () => {
		const { session, drivers, sent } = createSession();
		await session.prompt("first");
		const conv = (session as any).activeConv;
		const firstUser = conv.messages.find((m: any) => m.role === "user");

		const driver = drivers[0]!;
		const real = driver.sendPrompt.bind(driver);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		vi.spyOn(driver, "sendPrompt").mockImplementation(async (prompt, attachments, sink) => {
			await gate;
			await real(prompt, attachments, sink);
		});
		const running = session.prompt("second");
		await new Promise((resolve) => setTimeout(resolve, 10));

		await session.deleteMessage(firstUser.id);
		expect(conv.messages.some((m: any) => m.id === firstUser.id)).toBe(true);
		expect(noticesOf(sent)).toContainEqual({
			level: "error",
			text: "删除消息失败：Stop generation before deleting a message",
		});

		release();
		await running;
		session.dispose();
	});

	it("找不到消息：拒绝并回 notice，转录不动", async () => {
		const { session, sent } = createSession();
		await session.prompt("only");
		const conv = (session as any).activeConv;
		const before = conv.messages.length;

		await session.deleteMessage("ghost");

		expect(conv.messages).toHaveLength(before);
		expect(noticesOf(sent).at(-1)).toEqual({ level: "error", text: "删除消息失败：Message not found" });
		session.dispose();
	});
});

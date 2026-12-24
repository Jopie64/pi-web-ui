import { describe, expect, it, vi } from "vitest";
import type { UniversalAgentService } from "../../universal/universal-service.js";
import { createExternalSubagentsBridge } from "./external-subagents-bridge.js";

interface FakeConv {
	id: string;
	title?: string;
	messages?: Array<{ role?: string; content?: unknown }>;
	isSubagent?: boolean;
	isEphemeral?: boolean;
	subagentParentId?: string;
	subagentStreaming?: boolean;
	subagentState?: string;
	subagentType?: string;
	subagentPrompt?: string;
}

function fakeConv(over: Partial<FakeConv> & { id: string }): FakeConv {
	return {
		title: over.id,
		messages: [],
		isSubagent: true,
		isEphemeral: false,
		subagentState: "done",
		subagentType: "general",
		...over,
	};
}

function fakeSession(convs: FakeConv[] = [], over: Record<string, unknown> = {}) {
	const map = new Map(convs.map((c) => [c.id, c]));
	const session = {
		conversations: map,
		subagentToSnapshot: (conv: FakeConv) => ({
			convId: conv.id,
			type: conv.subagentType ?? "general",
			title: conv.title ?? conv.id,
			prompt: conv.subagentPrompt ?? "",
			state: conv.subagentStreaming ? "running" : (conv.subagentState ?? "done"),
			streaming: Boolean(conv.subagentStreaming),
			messageCount: conv.messages?.length ?? 0,
			output: "",
			parentId: conv.subagentParentId,
			persisted: !conv.isEphemeral,
		}),
		...over,
	};
	return session;
}

function bridgeOf(sessions: Map<string, unknown>, disk: FakeConv[] = []) {
	const svc = {
		sessions,
		get: (clientId: string) => sessions.get(clientId),
		store: { listSubagentConversationsAcrossProjects: () => disk },
	};
	const bridge = createExternalSubagentsBridge({
		ensureEngine: () => svc as never,
		getUniversalInstances: () => [["codex", svc as unknown as UniversalAgentService]],
	});
	return { bridge, svc };
}

describe("external-subagents-bridge · continue", () => {
	it("父身份匹配、空闲 → 调 continueSubagent 接回原线程", async () => {
		const conv = fakeConv({ id: "sub-1", subagentParentId: "parent-uuid" });
		const continueSubagent = vi.fn(async () => {});
		const session = fakeSession([conv], { steerSubagent: continueSubagent });
		const { bridge } = bridgeOf(new Map([["client-a", session]]));
		const res = await bridge.continue("sub-1", "接着干", "client-a", ["parent-uuid"]);
		expect(res).toMatchObject({ ok: true, convId: "sub-1", parentId: "parent-uuid", previousState: "done" });
		expect(continueSubagent).toHaveBeenCalledWith("sub-1", "接着干");
	});

	it("调用方不是父对话 → parent_missing，不调 continueSubagent", async () => {
		const conv = fakeConv({ id: "sub-1", subagentParentId: "parent-uuid" });
		const continueSubagent = vi.fn(async () => {});
		const session = fakeSession([conv], { steerSubagent: continueSubagent });
		const { bridge } = bridgeOf(new Map([["client-a", session]]));
		const res = await bridge.continue("sub-1", "x", "client-a", ["someone-else"]);
		expect(res).toMatchObject({ ok: false, error: "parent_missing" });
		expect(continueSubagent).not.toHaveBeenCalled();
	});

	it("还在跑 → running，不重复起线程", async () => {
		const conv = fakeConv({ id: "sub-1", subagentParentId: "parent-uuid", subagentStreaming: true });
		const continueSubagent = vi.fn(async () => {});
		const session = fakeSession([conv], { steerSubagent: continueSubagent });
		const { bridge } = bridgeOf(new Map([["client-a", session]]));
		const res = await bridge.continue("sub-1", "x", "client-a", ["parent-uuid"]);
		expect(res).toMatchObject({ ok: false, error: "running" });
		expect(continueSubagent).not.toHaveBeenCalled();
	});

	it("会话不存在 → not_found", async () => {
		const { bridge } = bridgeOf(new Map([["client-a", fakeSession()]]));
		expect(await bridge.continue("missing", "x", "client-a", ["p"])).toMatchObject({ ok: false, error: "not_found" });
	});
});

describe("external-subagents-bridge · listPersisted", () => {
	it("内存里的子代理与未加载的落盘子代理都列出来，按 convId 去重", () => {
		const inMemory = fakeConv({ id: "sub-mem", subagentParentId: "parent-uuid" });
		const onDiskOnly = fakeConv({
			id: "sub-disk",
			subagentParentId: "parent-uuid",
			messages: [{ role: "assistant", content: [{ type: "text", text: "落盘结论" }] }],
		});
		const session = fakeSession([inMemory]);
		const { bridge } = bridgeOf(new Map([["client-a", session]]), [inMemory, onDiskOnly]);
		const list = bridge.listPersisted();
		expect(list.map((s) => s.convId).sort()).toEqual(["sub-disk", "sub-mem"]);
		const diskSnap = list.find((s) => s.convId === "sub-disk")!;
		expect(diskSnap.parentId).toBe("parent-uuid");
		expect(diskSnap.output).toBe("落盘结论");
		expect(diskSnap.messageCount).toBe(1);
		expect(diskSnap.persisted).toBe(true);
	});

	it("父是通用引擎子会话（嵌套）的与非子代理会话不算跨引擎子代理", () => {
		const nested = fakeConv({ id: "sub-nested", subagentParentId: "subconv-123" });
		const plain = fakeConv({ id: "plain", isSubagent: false, subagentParentId: "parent-uuid" });
		const session = fakeSession([nested, plain]);
		const { bridge } = bridgeOf(new Map([["client-a", session]]));
		expect(bridge.listPersisted()).toEqual([]);
	});
});

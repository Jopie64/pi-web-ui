import { describe, expect, it, vi } from "vitest";
import type { ServerMessage } from "../shared/protocol.js";
import { handleSessionLifecycleMessage } from "./dispatch-domain-handlers.js";
import type { DispatchSession } from "./engine-service.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("会话树消息派发（/tree）", () => {
	it("get_session_tree 直传 conversationId 与 filter，同步返回已认领", () => {
		const cs = { getSessionTree: vi.fn() } as unknown as DispatchSession;
		const handled = handleSessionLifecycleMessage(
			{ type: "get_session_tree", conversationId: "c-1", filter: "all" },
			cs,
		);
		expect(handled).toBe(true);
		expect(cs.getSessionTree).toHaveBeenCalledWith("c-1", "all");
	});

	it("navigate_session_tree 入工作区队列：派发先返回，跳转随后执行", async () => {
		const navigateSessionTree = vi.fn(async () => {});
		const cs = { navigateSessionTree } as unknown as DispatchSession;
		const handled = handleSessionLifecycleMessage(
			{
				type: "navigate_session_tree",
				entryId: "e-1",
				conversationId: "c-1",
				summarize: true,
				customInstructions: "  只保留改过的文件 ",
				label: "旧方案",
				filter: "user",
			},
			cs,
		);
		expect(handled).toBe(true);
		expect(navigateSessionTree).not.toHaveBeenCalled();
		await tick();
		expect(navigateSessionTree).toHaveBeenCalledWith({
			entryId: "e-1",
			conversationId: "c-1",
			summarize: true,
			customInstructions: "  只保留改过的文件 ",
			label: "旧方案",
			filter: "user",
		});
	});

	it("引擎没接条目树：读树也回一帧 supported:false（界面不会一直转圈）", () => {
		const frames: ServerMessage[] = [];
		handleSessionLifecycleMessage(
			{ type: "get_session_tree", conversationId: "c-1", filter: "all" },
			{} as DispatchSession,
			(msg) => frames.push(msg),
		);
		const frame = frames[0];
		if (frame?.type !== "session_tree") throw new Error("expected session_tree");
		expect(frame.view.supported).toBe(false);
		expect(frame.view.conversationId).toBe("c-1");
		expect(frame.view.filter).toBe("all");
	});

	it("引擎没接导航：提示 + 回执 ok:false", () => {
		const frames: ServerMessage[] = [];
		const emitNotice = vi.fn();
		handleSessionLifecycleMessage(
			{ type: "navigate_session_tree", entryId: "e-1", conversationId: "c-1" },
			{ emitNotice } as unknown as DispatchSession,
			(msg) => frames.push(msg),
		);
		expect(emitNotice).toHaveBeenCalledWith(
			"error",
			"当前引擎不支持会话树",
			"This engine does not support the session tree",
		);
		const frame = frames[0];
		if (frame?.type !== "session_tree") throw new Error("expected session_tree");
		expect(frame.result?.ok).toBe(false);
		expect(frame.view.supported).toBe(false);
	});
});

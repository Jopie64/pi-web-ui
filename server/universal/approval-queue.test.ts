import { describe, expect, it, vi } from "vitest";
import type { BaseAgentDriver } from "./driver-base.js";
import { ApprovalQueue, type ApprovalQueueHost } from "./approval-queue.js";

function driver(): BaseAgentDriver {
	return { respondApproval: vi.fn(), supportsApprovalEdit: false } as unknown as BaseAgentDriver;
}

function setup(over: Partial<ApprovalQueueHost> = {}) {
	const defaultDriver = driver();
	const host: ApprovalQueueHost = {
		clientId: () => "c1",
		sinkCount: () => 1,
		canWaitForDetachedClient: () => false,
		defaultDriver: () => defaultDriver,
		send: vi.fn(),
		emitNotice: vi.fn(),
		...over,
	};
	return { queue: new ApprovalQueue(host), host, defaultDriver };
}

describe("ApprovalQueue", () => {
	it("请求时下发待审批帧，决议后回执且不可重复决议", () => {
		const { queue, host } = setup();
		const d = driver();
		queue.request("req-1", "bash", { command: "ls" }, d);
		expect(host.send).toHaveBeenCalledWith(
			expect.objectContaining({ type: "tool_approval_pending", id: "req-1", toolName: "bash" }),
		);

		expect(queue.resolve("req-1", "approve")).toBe(true);
		expect(d.respondApproval).toHaveBeenCalledWith("req-1", "approve", undefined, undefined);
		expect(host.send).toHaveBeenCalledWith({ type: "tool_approval_resolved", id: "req-1" });
		expect(queue.resolve("req-1", "deny")).toBe(false);
	});

	it("没有已连接界面且不会等待重连时直接拒绝并提示", () => {
		const { queue, host } = setup({ sinkCount: () => 0 });
		const d = driver();
		queue.request("req-2", "edit", {}, d);
		expect(d.respondApproval).toHaveBeenCalledWith("req-2", "deny", undefined, "no attached client");
		expect(host.emitNotice).toHaveBeenCalledWith("warning", expect.any(String), expect.any(String));
		expect(host.send).not.toHaveBeenCalled();
	});

	it("denyPending 按会话过滤，快照投影也只含该会话", () => {
		const { queue } = setup();
		const da = driver();
		const db = driver();
		queue.request("a", "bash", {}, da, { conversationId: "conv-a" });
		queue.request("b", "bash", {}, db, { conversationId: "conv-b" });

		expect(queue.pendingForSnapshot("conv-a")).toEqual([
			expect.objectContaining({ id: "a", toolName: "bash", conversationId: "conv-a" }),
		]);

		queue.denyPending("aborted", "conv-a");
		expect(da.respondApproval).toHaveBeenCalledWith("a", "deny", undefined, "aborted");
		expect(db.respondApproval).not.toHaveBeenCalled();
		expect(queue.pendingForSnapshot("conv-b")).toHaveLength(1);
	});

	it("子代理的审批在它自己的 driver 上决议", () => {
		const { queue, defaultDriver } = setup();
		const sub = driver();
		queue.request("s-1", "bash", {}, sub, { idPrefix: "sub:" });
		queue.resolve("sub:s-1", "deny", undefined, "nope");
		expect(sub.respondApproval).toHaveBeenCalledWith("s-1", "deny", undefined, "nope");
		expect(defaultDriver.respondApproval).not.toHaveBeenCalled();
	});
});

import { describe, expect, it } from "vitest";
import type { ServerMessage } from "../../../../../shared/protocol.js";
import type { TransportPort } from "../../contracts/ports.js";
import { InteractionInbox } from "./inbox.js";
import { createApprovalWaiter } from "./wire.js";

function makeRig(options: { nextId?: () => string; lang?: () => string } = {}) {
	const settled: unknown[] = [];
	const inbox = new InteractionInbox((kind, id, result) => {
		settled.push({ kind, id, result });
	});
	const frames: ServerMessage[] = [];
	let throwOnSend = false;
	const transport: TransportPort = {
		send(msg) {
			if (throwOnSend) throw new Error("send failed");
			frames.push(msg);
		},
		isClosed: () => false,
	};
	const waiter = createApprovalWaiter({ inbox, transport, ...options });
	return { waiter, inbox, frames, settled, setThrowOnSend: (v: boolean) => (throwOnSend = v) };
}

type PendingFrame = Extract<ServerMessage, { type: "tool_approval_pending" }>;
const pendingFrames = (frames: ServerMessage[]): PendingFrame[] =>
	frames.filter((f): f is PendingFrame => f.type === "tool_approval_pending");

describe("interactions/wire · 双语与命中详情透传", () => {
	it("reasonEn / hits / 完整 category 逐字段透传（客户端按界面语言取）", () => {
		const { waiter, frames } = makeRig();
		void waiter.request({
			conversationId: "c1",
			toolName: "bash",
			params: { command: "rm -rf /tmp/x" },
			reason: "检测到高风险删除",
			reasonEn: "Detected high-risk deletion",
			category: {
				id: "bash.rm-rf",
				label: "递归/强制删除 (rm -rf)",
				labelEn: "Recursive/force delete (rm -rf)",
			},
			hits: [
				{
					ruleId: "builtin.bash.rm-rf",
					label: "递归/强制删除 (rm -rf)",
					labelEn: "Recursive/force delete (rm -rf)",
					field: "command",
					index: 0,
					length: 11,
					text: "rm -rf /tmp/",
				},
			],
		});

		const frame = pendingFrames(frames)[0];
		expect(frame?.reason).toBe("检测到高风险删除");
		expect(frame?.reasonEn).toBe("Detected high-risk deletion");
		expect(frame?.category).toEqual({
			id: "bash.rm-rf",
			label: "递归/强制删除 (rm -rf)",
			labelEn: "Recursive/force delete (rm -rf)",
		});
		expect(frame?.hits).toHaveLength(1);
		expect(frame?.hits?.[0]?.text).toBe("rm -rf /tmp/");
		// 快照同源：面板/队列投影也拿得到双语与命中。
		expect(waiter.pendingForSnapshot("c1")[0]?.reasonEn).toBe("Detected high-risk deletion");
	});

	it("注入的 lang=en：内部拒绝理由用英文（默认仍是中文）", async () => {
		const en = makeRig({ lang: () => "en" });
		en.setThrowOnSend(true);
		await expect(en.waiter.request({ conversationId: "c1", toolName: "bash" })).resolves.toEqual({
			decision: "deny",
			reason: "Failed to send the approval frame",
		});

		const zh = makeRig();
		zh.setThrowOnSend(true);
		await expect(zh.waiter.request({ conversationId: "c1", toolName: "bash" })).resolves.toEqual({
			decision: "deny",
			reason: "审批帧发送失败",
		});
	});

	it("abort 信号：立即结算成 deny 并清掉登记（不悬挂）", async () => {
		const { waiter, inbox, frames } = makeRig({ lang: () => "en" });
		const ac = new AbortController();
		const pending = waiter.request({ conversationId: "c1", toolName: "bash", signal: ac.signal });
		expect(pendingFrames(frames)).toHaveLength(1);
		ac.abort();
		await expect(pending).resolves.toEqual({ decision: "deny", reason: "Approval aborted" });
		expect(inbox.size("approval")).toBe(0);
		expect(waiter.pendingForSnapshot("c1")).toEqual([]);
	});
});

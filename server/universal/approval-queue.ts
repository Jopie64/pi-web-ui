/**
 * 工具审批队列：引擎发来的审批请求、无人可答/无人值守超时的自动拒绝、
 * 人工决议与快照投影。
 *
 * 从 universal-session.ts 的巨型类里抽出（同一个文件目录下的协作对象）：
 * 只碰自己这两张表，其余通过窄端口进。
 */
import type { ServerMessage, UiToolApproval } from "../../shared/protocol.js";
import { unattendedApprovalTimeoutMs } from "../tool-approval.js";
import type { BaseAgentDriver } from "./driver-base.js";

export interface ApprovalQueueHost {
	clientId: () => string;
	sinkCount: () => number;
	canWaitForDetachedClient: () => boolean;
	defaultDriver: () => BaseAgentDriver;
	send: (msg: ServerMessage) => void;
	emitNotice: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
}

export interface PendingApprovalEntry {
	requestId: string;
	toolName: string;
	driver?: BaseAgentDriver;
	conversationId?: string;
	/** Re-sent to a sink that attaches after a refresh, so the dialog survives the gap. */
	frame: Extract<ServerMessage, { type: "tool_approval_pending" }>;
}

export class ApprovalQueue {
	private readonly pending = new Map<string, PendingApprovalEntry>();
	/** Auto-deny timers for approvals nobody may answer (unattended runs). */
	private readonly timers = new Map<string, NodeJS.Timeout>();

	constructor(private readonly host: ApprovalQueueHost) {}

	/**
	 * Ask the UI to approve one engine tool call. Shared by the session driver and its
	 * subagents: subagent prompts are surfaced in the parent conversation so a human can
	 * answer them, and they keep the same safety rails (deny when nobody is attached,
	 * watchdog for unattended clients).
	 */
	request(
		requestId: string,
		toolName: string,
		params: Record<string, unknown>,
		driver: BaseAgentDriver,
		opts?: {
			idPrefix?: string;
			reason?: string;
			reasonEn?: string;
			conversationTitle?: string;
			suggestions?: unknown[];
			conversationId?: string;
		},
	): void {
		const id = `${opts?.idPrefix ?? ""}${requestId}`;
		const convId = opts?.conversationId;
		const frame: Extract<ServerMessage, { type: "tool_approval_pending" }> = {
			type: "tool_approval_pending",
			id,
			toolCallId: `tc-${requestId}`,
			toolName,
			params,
			reason: opts?.reason ?? "",
			reasonEn: opts?.reasonEn ?? "",
			scopeless: true,
			argsEditable: driver.supportsApprovalEdit === true,
			...(opts?.conversationTitle ? { conversationTitle: opts.conversationTitle } : {}),
			...(convId ? { conversationId: convId } : {}),
			...(opts?.suggestions ? { suggestions: opts.suggestions } : {}),
		};
		if (this.host.sinkCount() === 0 && !this.host.canWaitForDetachedClient()) {
			void driver.respondApproval(requestId, "deny", undefined, "no attached client");
			this.host.emitNotice(
				"warning",
				`无人可答的审批（该会话没有已连接的界面）：已拒绝工具 ${toolName}。`,
				`Approval nobody can answer (no attached client): tool ${toolName} was denied.`,
			);
			return;
		}
		this.pending.set(id, {
			requestId,
			toolName,
			driver,
			conversationId: opts?.conversationId,
			frame,
		});
		const timeoutMs = unattendedApprovalTimeoutMs(this.host.clientId());
		if (timeoutMs !== null) {
			const timer = setTimeout(() => {
				this.timers.delete(id);
				const entry = this.pending.get(id);
				if (!entry) return;
				this.pending.delete(id);
				void (entry.driver ?? driver).respondApproval(entry.requestId, "deny", undefined, "unattended timeout");
				this.host.send({ type: "tool_approval_resolved", id });
				this.host.emitNotice(
					"warning",
					`无人值守审批超时（${Math.round(timeoutMs / 1000)}s）：已拒绝工具 ${toolName}。`,
					`Unattended approval timed out after ${Math.round(timeoutMs / 1000)}s: tool ${toolName} was denied.`,
				);
			}, timeoutMs);
			timer.unref?.();
			this.timers.set(id, timer);
		}
		this.host.send(frame);
	}

	resolve(
		id: string,
		decision: "approve" | "edit" | "deny",
		editedParams?: Record<string, unknown>,
		reason?: string,
	): boolean {
		const entry = this.pending.get(id);
		if (!entry) return false;
		this.pending.delete(id);
		this.clearTimer(id);
		// A subagent prompt must be answered on the subagent own driver (its own CLI process).
		void (entry.driver ?? this.host.defaultDriver()).respondApproval(entry.requestId, decision, editedParams, reason);
		this.host.send({ type: "tool_approval_resolved", id });
		return true;
	}

	private clearTimer(id: string): void {
		const timer = this.timers.get(id);
		if (!timer) return;
		clearTimeout(timer);
		this.timers.delete(id);
	}

	/** Deny every outstanding approval (turn aborted/ended) so the engine never hangs. */
	denyPending(reason: string, conversationId?: string): void {
		if (this.pending.size === 0) return;
		for (const [id, entry] of this.pending) {
			if (conversationId && entry.conversationId !== conversationId) continue;
			this.clearTimer(id);
			void (entry.driver ?? this.host.defaultDriver()).respondApproval(entry.requestId, "deny", undefined, reason);
			this.host.send({ type: "tool_approval_resolved", id });
			this.pending.delete(id);
		}
	}

	/**
	 * Project pending approvals into the snapshot so a refreshed page restores the dialogs.
	 * Approvals resolved while nobody was attached are gone from the map; a later full
	 * snapshot (attach, new_chat, switch_session, takeover) restore the dialog by itself.
	 */
	pendingForSnapshot(conversationId: string): UiToolApproval[] {
		const out: UiToolApproval[] = [];
		for (const entry of this.pending.values()) {
			if (entry.conversationId && entry.conversationId !== conversationId) continue;
			const frame = entry.frame;
			out.push({
				id: frame.id,
				toolCallId: frame.toolCallId,
				toolName: frame.toolName,
				params: frame.params,
				reason: frame.reason,
				reasonEn: frame.reasonEn,
				...(frame.conversationId ? { conversationId: frame.conversationId } : {}),
				...(frame.conversationTitle ? { conversationTitle: frame.conversationTitle } : {}),
				...(frame.scopeless ? { scopeless: true } : {}),
				...(frame.argsEditable ? { argsEditable: true } : {}),
			});
		}
		return out;
	}
}

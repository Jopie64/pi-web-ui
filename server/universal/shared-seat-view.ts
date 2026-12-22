/**
 * 通用引擎（claude / codex / agy / opencode / dsh / durable …）的跨席位共享会话视图。
 *
 * 与 pi 引擎的 `SharedViewerRegistry` 同一模型：对话留在宿主席位（owner `UniversalSession`）
 * 不迁移所有权；观众只是附着到目标对话上，拿到带 `sharedConversation` 标记的实时快照，
 * 写入消息由本模块路由回宿主对话（不切宿主活动对话）。出帧闸复用 `SnapshotChannel`：
 * 每个观众一条独立基线，宿主状态变化按各自 rev 推全量 / 增量。
 */
import type { ClientMessage, QuestionAnswer, ServerMessage, UiState } from "../../shared/protocol.js";
import type { DispatchSession } from "../engine-service.js";
import { buildSnapshotProduct, SnapshotChannel } from "../snapshot-channel.js";
import { parseSlash } from "../slash-commands.js";
import type { UniversalSession } from "./universal-session.js";

type FrameSender = (msg: ServerMessage) => boolean | void;

export interface SharedSeatView {
	ownerId: string;
	conversationId: string;
	readOnly: boolean;
	send: FrameSender;
	/** 观众自己这条投递流的版本号（只增不减；与宿主席位的 rev 无关）。 */
	rev: number;
	channel: SnapshotChannel;
}

export interface SharedSeatViewsDeps {
	sessions: () => ReadonlyMap<string, UniversalSession>;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error ?? "");
}

export class SharedSeatViews {
	private readonly viewers = new Map<string, SharedSeatView>();
	/** 每条连接的共享帧出口（优先 `sendShared`，没有就退回普通 send）。 */
	private readonly senders = new Map<string, FrameSender>();

	constructor(private readonly deps: SharedSeatViewsDeps) {}

	/** 记录某客户端的帧出口；若它正开着共享视图，换到新出口并补一帧全量。 */
	bindSender(clientId: string, send: FrameSender): void {
		if (!clientId) return;
		this.senders.set(clientId, send);
		const entry = this.viewers.get(clientId);
		if (!entry) return;
		if (entry.send !== send) {
			entry.channel = new SnapshotChannel();
			entry.send = send;
		}
		this.pushEntry(entry, { force: true });
	}

	entry(viewerId: string): SharedSeatView | undefined {
		return this.viewers.get(viewerId);
	}

	open(
		viewerId: string,
		ownerId: string,
		convId: string,
		send: FrameSender,
		options?: { readOnly?: boolean },
	): boolean {
		const owner = this.deps.sessions().get(ownerId);
		const conv = owner?.heldConversations().find((item) => item.id === convId);
		if (!owner || !conv) return false;
		const readOnly = options?.readOnly === true || conv.subagentReadOnly === true;
		const prev = this.viewers.get(viewerId);
		const sameTarget = Boolean(prev && prev.ownerId === ownerId && prev.conversationId === convId);
		const entry: SharedSeatView = {
			ownerId,
			conversationId: convId,
			readOnly,
			send,
			rev: sameTarget ? prev!.rev : 0,
			channel: sameTarget && prev!.send === send ? prev!.channel : new SnapshotChannel(),
		};
		this.viewers.set(viewerId, entry);
		this.pushEntry(entry, { force: true });
		return true;
	}

	/** 用该客户端已登记的出口附着（`navigate_question` / 控制权交接等没有显式 send 的路径）。 */
	attach(viewerId: string, ownerId: string, convId: string, options?: { readOnly?: boolean }): boolean {
		const send = this.viewers.get(viewerId)?.send ?? this.senders.get(viewerId);
		if (!send) return false;
		return this.open(viewerId, ownerId, convId, send, options);
	}

	close(viewerId: string): boolean {
		return this.viewers.delete(viewerId);
	}

	cleanupClient(clientId: string): void {
		this.cleanupViewer(clientId);
		for (const [viewerId, entry] of [...this.viewers]) {
			if (entry.ownerId === clientId) this.viewers.delete(viewerId);
		}
	}

	cleanupViewer(clientId: string): void {
		this.viewers.delete(clientId);
		this.senders.delete(clientId);
	}

	dispose(): void {
		this.viewers.clear();
		this.senders.clear();
	}

	target(viewerId: string): { conversationId: string; owner: DispatchSession; ownerClientId: string } | undefined {
		const entry = this.viewers.get(viewerId);
		if (!entry) return undefined;
		const owner = this.deps.sessions().get(entry.ownerId);
		if (!owner || !owner.hasConversation(entry.conversationId)) {
			this.viewers.delete(viewerId);
			return undefined;
		}
		return { conversationId: entry.conversationId, owner, ownerClientId: entry.ownerId };
	}

	/** 宿主席位的一次广播 / 出帧信号：刷新附着在它上面的共享视图，并转发交互帧与流式增量。 */
	onOwnerSignal(ownerId: string, msg: ServerMessage | null): void {
		if (this.viewers.size === 0) return;
		if (msg === null || msg.type === "snapshot" || msg.type === "snapshot_delta") {
			this.refreshOwner(ownerId);
			return;
		}
		if (msg.type === "notice") {
			for (const entry of this.viewers.values()) {
				if (entry.ownerId === ownerId) this.deliver(entry, msg);
			}
			return;
		}
		if (
			msg.type === "question_pending" ||
			msg.type === "question_retracted" ||
			msg.type === "tool_approval_pending" ||
			msg.type === "tool_approval_resolved"
		) {
			this.relayInteraction(ownerId, msg);
			this.refreshOwner(ownerId);
			return;
		}
		if (msg.type === "message_delta" || msg.type === "plan_updated") {
			const convId = msg.conversationId;
			for (const entry of this.viewers.values()) {
				if (entry.ownerId === ownerId && entry.conversationId === convId) this.deliver(entry, msg);
			}
		}
	}

	refreshOwner(ownerId: string, options: { force?: boolean } = {}): void {
		if (this.viewers.size === 0) return;
		for (const [viewerId, entry] of [...this.viewers]) {
			if (entry.ownerId !== ownerId) continue;
			if (!this.pushEntry(entry, options)) this.viewers.delete(viewerId);
		}
	}

	refreshViewer(viewerId: string, options: { force?: boolean } = {}): boolean {
		const entry = this.viewers.get(viewerId);
		if (!entry) return false;
		if (this.pushEntry(entry, options)) return true;
		this.viewers.delete(viewerId);
		return false;
	}

	sendFrame(viewerId: string, msg: ServerMessage): boolean {
		const entry = this.viewers.get(viewerId);
		return entry ? this.deliver(entry, msg) : false;
	}

	/** 给某个客户端发一帧（有共享出口走共享出口，否则退回登记过的普通出口）。 */
	sendClient(clientId: string, msg: ServerMessage): boolean {
		const entry = this.viewers.get(clientId);
		if (entry) return this.deliver(entry, msg);
		const send = this.senders.get(clientId);
		if (!send) return false;
		try {
			return send(msg) !== false;
		} catch {
			return false;
		}
	}

	/** 观众消息路由回宿主对话（不切宿主活动对话）。返回 `false` = 不归共享视图处理。 */
	dispatch(viewerId: string, msg: ClientMessage): boolean {
		const entry = this.viewers.get(viewerId);
		if (!entry) return false;
		const owner = this.deps.sessions().get(entry.ownerId);
		const conv = owner?.heldConversations().find((item) => item.id === entry.conversationId);
		if (!owner || !conv) {
			this.viewers.delete(viewerId);
			return false;
		}
		const notice = (level: "info" | "warning" | "error", text: string, textEn: string): void => {
			this.sendFrame(viewerId, { type: "notice", level, text, textEn });
		};
		const rejectReadOnly = (): true => {
			notice(
				"warning",
				"只在只读查看这条对话，不能进行该操作",
				"This is a read-only shared view; that action is not allowed.",
			);
			return true;
		};
		switch (msg.type) {
			case "get_state":
				this.refreshViewer(viewerId, { force: msg.rev === undefined });
				return true;
			case "prompt": {
				if (entry.readOnly) return rejectReadOnly();
				const text = String(msg.text ?? "");
				if (!text.trim() && !(msg.attachments && msg.attachments.length > 0)) return true;
				if (parseSlash(text)) {
					notice(
						"warning",
						"共享视图暂不支持斜杠命令——请在原持有端执行",
						"Slash commands are not supported in a shared view yet — run them on the original endpoint.",
					);
					return true;
				}
				void owner
					.prompt(text, msg.attachments, msg.queue === true, conv, "", msg.clientId, viewerId)
					.catch((error) => {
						notice("error", `发送失败：${errorText(error)}`, `Failed to send: ${errorText(error)}`);
					});
				return true;
			}
			case "queue_remove":
				if (entry.readOnly) return rejectReadOnly();
				owner.removeQueued(msg.kind, msg.text, msg.index, msg.id, conv.id);
				return true;
			case "abort":
				if (entry.readOnly) return rejectReadOnly();
				void owner.abort(conv.id).catch(() => {});
				return true;
			case "retry_last":
				if (entry.readOnly) return rejectReadOnly();
				void owner.retryLast(conv.id).catch((error) => {
					notice("error", `重试失败：${errorText(error)}`, `Retry failed: ${errorText(error)}`);
				});
				return true;
			case "edit_message":
				if (entry.readOnly) return rejectReadOnly();
				void owner.editMessage(msg.messageId, msg.text, msg.attachments, conv.id).catch((error) => {
					notice("error", `编辑消息失败：${errorText(error)}`, `Failed to edit message: ${errorText(error)}`);
				});
				return true;
			case "delete_message":
				if (entry.readOnly) return rejectReadOnly();
				void owner.deleteMessage(msg.messageId, conv.id).catch((error) => {
					notice("error", `删除消息失败：${errorText(error)}`, `Failed to delete message: ${errorText(error)}`);
				});
				return true;
			case "set_model":
			case "set_thinking":
				if (entry.readOnly) return rejectReadOnly();
				notice(
					"info",
					"该引擎的模型 / 思考档位按席位共享，请在原持有端切换",
					"Model / thinking settings on this engine are shared per seat; switch them on the original endpoint.",
				);
				return true;
			case "set_plan_mode":
				if (entry.readOnly) return rejectReadOnly();
				void owner.setPlanMode(msg.enabled, conv.id).catch(() => {});
				return true;
			case "set_delegate_mode":
				if (entry.readOnly) return rejectReadOnly();
				void owner.setDelegateMode(msg.enabled, conv.id).catch(() => {});
				return true;
			case "set_approval_policy":
				if (entry.readOnly) return rejectReadOnly();
				notice(
					"info",
					"当前引擎不支持在共享视图里修改审批策略",
					"This engine does not support changing the approval policy from a shared view.",
				);
				return true;
			case "rollback_session":
				if (entry.readOnly) return rejectReadOnly();
				void owner.rollbackSession(msg.messageId, conv.id, msg.restoreWorkspace).catch((error) => {
					notice("error", `回滚失败：${errorText(error)}`, `Rollback failed: ${errorText(error)}`);
				});
				return true;
			case "fork_session":
				if (entry.readOnly) return rejectReadOnly();
				notice(
					"info",
					"共享视图暂不支持分叉会话——请在原端操作",
					"Forking is not supported from a shared view yet — do it on the original endpoint.",
				);
				return true;
			default:
				return false;
		}
	}

	resolveQuestion(
		viewerId: string,
		id: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
	): boolean {
		const entry = this.viewers.get(viewerId);
		if (!entry) return false;
		return this.deps.sessions().get(entry.ownerId)?.resolveQuestion(id, answers, cancelled, cancelReason) ?? false;
	}

	resolveToolApproval(
		viewerId: string,
		id: string,
		decision: "approve" | "deny" | "edit",
		editedParams?: unknown,
		reason?: string,
		scope?: "once" | "category" | "all",
	): boolean {
		const entry = this.viewers.get(viewerId);
		if (!entry) return false;
		return (
			this.deps
				.sessions()
				.get(entry.ownerId)
				?.resolveToolApproval(id, decision, editedParams as Record<string, unknown> | undefined, reason, scope) ?? false
		);
	}

	private relayInteraction(ownerId: string, msg: ServerMessage): void {
		const convId = "conversationId" in msg ? (msg.conversationId as string | undefined) : undefined;
		for (const entry of this.viewers.values()) {
			if (entry.ownerId !== ownerId) continue;
			if (convId && entry.conversationId !== convId) continue;
			this.deliver(entry, { ...msg, owner: ownerId, global: true } as ServerMessage);
		}
	}

	private pushEntry(entry: SharedSeatView, options: { force?: boolean }): boolean {
		const owner = this.deps.sessions().get(entry.ownerId);
		if (!owner) return false;
		const rev = entry.rev + 1;
		const state: UiState | null = owner.sharedSnapshotState(entry.conversationId, rev, {
			owner: entry.ownerId,
			conversationId: entry.conversationId,
			readOnly: entry.readOnly,
		});
		if (!state) return false;
		entry.rev = rev;
		const { messages, ...light } = state;
		const product = buildSnapshotProduct({ ...light, rev }, messages);
		entry.channel.push(product, (message) => this.deliver(entry, message), options);
		return true;
	}

	private deliver(entry: SharedSeatView, message: ServerMessage): boolean {
		try {
			return entry.send(message) !== false;
		} catch {
			return false;
		}
	}
}

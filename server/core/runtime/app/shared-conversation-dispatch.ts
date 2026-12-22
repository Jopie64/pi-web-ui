/**
 * 共享会话的写入路由：把观众（viewer）发来的会话级消息转给宿主运行时（owner）的目标对话。
 *
 * 所有权不迁移：观众只是附着在别人的对话上；发送 / 排队 / 抢占 / 中止 / 撤回 / 改模型等
 * 全部发生在宿主运行时的同一条对话状态机上（同一时刻只有一个活跃运行）。
 */
import type { ClientMessage } from "../../../../shared/protocol.js";
import { parseSlash } from "../../../slash-commands.js";
import type { ClientRuntime } from "./client-runtime.js";
import type { SharedViewerRegistry } from "./shared-conversation.js";

export interface SharedDispatchDeps {
	sharedViewers: SharedViewerRegistry;
	runtimes: ReadonlyMap<string, ClientRuntime>;
}

function notice(
	deps: SharedDispatchDeps,
	viewerId: string,
	level: "info" | "warning" | "error",
	text: string,
	textEn: string,
): void {
	deps.sharedViewers.sendFrame(viewerId, { type: "notice", level, text, textEn });
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error ?? "");
}

export function dispatchSharedConversationMessage(
	deps: SharedDispatchDeps,
	viewerId: string,
	msg: ClientMessage,
): boolean {
	const viewer = deps.sharedViewers.entry(viewerId);
	if (!viewer) return false;
	const owner = deps.runtimes.get(viewer.ownerId);
	const conv = owner?.registry.get(viewer.conversationId);
	if (!owner || !conv) return false;
	const rejectReadOnly = (): true => {
		notice(
			deps,
			viewerId,
			"warning",
			"只在只读查看这条对话，不能进行该操作",
			"This is a read-only shared view; that action is not allowed.",
		);
		return true;
	};
	switch (msg.type) {
		case "get_state": {
			deps.sharedViewers.refreshViewer(viewerId, deps.runtimes, { force: msg.rev === undefined });
			return true;
		}
		case "prompt": {
			if (viewer.readOnly) return rejectReadOnly();
			const text = String(msg.text ?? "");
			if (!text.trim() && !(msg.attachments && msg.attachments.length > 0)) return true;
			if (parseSlash(text)) {
				notice(
					deps,
					viewerId,
					"warning",
					"共享视图暂不支持斜杠命令——请在原持有端执行",
					"Slash commands are not supported in a shared view yet — run them on the original endpoint.",
				);
				return true;
			}
			const handlers = owner.handlers();
			const submit = handlers.submitPromptToConversation;
			if (!submit) {
				notice(
					deps,
					viewerId,
					"warning",
					"当前引擎不支持在共享视图里发送消息",
					"This engine does not support sending messages into a shared view.",
				);
				return true;
			}
			void submit
				.call(handlers, conv.id, {
					text,
					...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
					queue: msg.queue === true,
					...(msg.clientId ? { clientId: msg.clientId } : {}),
					// 发起端 = 观众；宿主运行时只负责执行，输入控制权归真正发起的端点。
					controllerId: viewerId,
				})
				.catch((error) => {
					notice(deps, viewerId, "error", `发送失败：${errorText(error)}`, `Failed to send: ${errorText(error)}`);
				});
			return true;
		}
		case "queue_remove": {
			if (viewer.readOnly) return rejectReadOnly();
			void owner.removeQueuedFor(conv.id, msg.kind, msg.text, msg.index, msg.id).catch((error) => {
				notice(
					deps,
					viewerId,
					"error",
					`撤回排队消息失败：${errorText(error)}`,
					`Failed to remove queued message: ${errorText(error)}`,
				);
			});
			return true;
		}
		case "abort": {
			if (viewer.readOnly) return rejectReadOnly();
			const opened = owner.options.sessions?.get(conv.id);
			if (!opened?.session.abort) {
				notice(deps, viewerId, "warning", "当前没有可中止的运行", "There is no active run to stop.");
				return true;
			}
			void Promise.resolve(opened.session.abort())
				.catch(() => {})
				.finally(() => owner.publisher.request());
			return true;
		}
		case "retry_last": {
			if (viewer.readOnly) return rejectReadOnly();
			void owner.handlers().retryLast?.(conv.id);
			return true;
		}
		case "edit_message": {
			if (viewer.readOnly) return rejectReadOnly();
			void owner.handlers().editMessage?.(msg.messageId, msg.text, msg.attachments, conv.id);
			return true;
		}
		case "delete_message": {
			if (viewer.readOnly) return rejectReadOnly();
			void owner.handlers().deleteMessage?.(msg.messageId, conv.id);
			return true;
		}
		case "set_model": {
			if (viewer.readOnly) return rejectReadOnly();
			// 共享视图只改这条对话的会话模型，不写宿主的项目记忆（避免顺带改掉原端该项目的默认模型）。
			void owner.handlers().setModel?.(msg.modelId, { conversationId: conv.id, remember: false });
			return true;
		}
		case "set_thinking": {
			if (viewer.readOnly) return rejectReadOnly();
			owner.handlers().setThinking?.(msg.level, conv.id);
			return true;
		}
		case "set_plan_mode": {
			if (viewer.readOnly) return rejectReadOnly();
			void owner.handlers().setPlanMode?.(msg.enabled, conv.id);
			return true;
		}
		case "set_delegate_mode": {
			if (viewer.readOnly) return rejectReadOnly();
			void owner.handlers().setDelegateMode?.(msg.enabled, conv.id);
			return true;
		}
		case "set_approval_policy": {
			if (viewer.readOnly) return rejectReadOnly();
			owner.handlers().setApprovalPolicy?.({
				conversationId: conv.id,
				allowAll: msg.allowAll,
				categories: msg.categories,
			});
			return true;
		}
		case "rollback_session": {
			if (viewer.readOnly) return rejectReadOnly();
			void owner.handlers().rollbackSession?.(msg.messageId, conv.id, msg.restoreWorkspace);
			return true;
		}
		case "fork_session": {
			if (viewer.readOnly) return rejectReadOnly();
			notice(
				deps,
				viewerId,
				"info",
				"共享视图暂不支持分叉会话——请在原端操作",
				"Forking is not supported from a shared view yet — do it on the original endpoint.",
			);
			return true;
		}
		default:
			return false;
	}
}

/**
 * WS 网关的本地命令：客户端消息里由本进程直接处理的 20 类命令。
 *
 * 从 server/modules/ws-gateway/index.ts 拆出（见 design/2026-12-17-ws-gateway-split.md）。
 * 无状态工厂直接 import；连接级状态由 LocalCommandLink 注入，let 变量必须实时读写。
 */
import type { DispatchSession } from "../../core/runtime/engine-service.js";
import type { ServerMessage } from "../../../shared/protocol.js";
import { managedRefusal } from "../../managed.js";
import { materializeNativeCliReferences } from "../../native-cli-references.js";
import { probeAllEngines } from "../../engine-probe.js";
import { refuse } from "../../ws-refusal.js";
import { tabsRefusal } from "../../tabs.js";
import type { ClientMessage } from "../../../shared/protocol.js";
import type { EngineService } from "../../core/runtime/engine-service.js";
import type { MessageWindowTap } from "../../message-window.js";
import type { MultiEngineBroker } from "../../multi-engine.js";
import type { WsGatewayDeps } from "./index.js";
import { respondState } from "./snapshot.js";
import type { PendingCommandQueue } from "../../ws-pending-queue.js";
import type { TrackedWebSocket } from "./index.js";

/** 连接级状态端口：let 变量必须实时读写。 */
export interface LocalCommandLink {
	send: (msg: ServerMessage) => boolean | void;
	clientId(): string | null;
	closed(): boolean;
	broker(): MultiEngineBroker | null;
	clientCwd(): string;
	setClientCwd(path: string): void;
	attachDone(): boolean;
	ws: TrackedWebSocket;
	windowTap: MessageWindowTap;
	handleSwitchEngine: (msg: Extract<ClientMessage, { type: "switch_engine" }>) => Promise<void>;
	handleUninstallEngine: (msg: Extract<ClientMessage, { type: "uninstall_engine" }>) => Promise<void>;
	handleUpdateEngine: (msg: Extract<ClientMessage, { type: "update_engine" }>) => Promise<void>;
	dispatchToSession: (msg: ClientMessage, cs: DispatchSession, targetService?: EngineService) => void;
	pending: PendingCommandQueue;
}

export type LocalCommands = (msg: ClientMessage, wireBytes?: number) => void;

export function createLocalCommands(
	deps: LocalCommandLink &
		Pick<WsGatewayDeps, "DATA_DIR" | "MANAGED" | "TABS" | "clientTerminals" | "service" | "sharedStateStore">,
): LocalCommands {
	const {
		send,
		clientId,
		closed,
		broker,
		clientCwd,
		setClientCwd,
		attachDone,
		ws,
		windowTap,
		handleSwitchEngine,
		handleUninstallEngine,
		handleUpdateEngine,
		dispatchToSession,
		pending,
		DATA_DIR,
		MANAGED,
		TABS,
		clientTerminals,
		service,
		sharedStateStore,
	} = deps;
	return (msg, wireBytes) => {
		if (!clientId()) {
			if (!pending.push(msg, wireBytes)) ws.close(1009, "Pending command budget exceeded");
			return;
		}

		if (msg.type === "switch_engine") {
			void handleSwitchEngine(msg);
			return;
		}

		if (msg.type === "update_engine") {
			void handleUpdateEngine(msg);
			return;
		}

		if (msg.type === "uninstall_engine") {
			void handleUninstallEngine(msg);
			return;
		}

		if (msg.type === "check_engines") {
			void probeAllEngines(msg.force).then((engines) => {
				if (!closed()) send({ type: "engines_status", engines });
				if (!closed()) void broker()?.refreshInstalledEngines();
			});
			return;
		}

		const cid = clientId();
		if (!cid) return;
		const cs = broker()?.getActiveSession() ?? service.get(cid);
		if (!cs || !attachDone()) {
			if (!pending.push(msg, wireBytes)) ws.close(1009, "Pending command budget exceeded");
			return;
		}
		if (msg.type === "load_earlier_messages") {
			const sharedTarget = service.sharedConversationTarget?.(cid);
			if (sharedTarget && msg.conversationId && msg.conversationId !== sharedTarget.conversationId) return;
			windowTap.setScope(
				sharedTarget
					? `shared:${JSON.stringify([sharedTarget.ownerClientId, sharedTarget.conversationId])}`
					: `local:${cid}`,
			);
			let handled = windowTap.loadEarlier({
				count: msg.count,
				all: msg.all,
				conversationId: msg.conversationId,
				beforeId: msg.beforeId,
				before: msg.before,
				historyGeneration: msg.historyGeneration,
			});
			if (!handled && cs) {
				const shared = service.sharedConversationTarget?.(cid);
				const historyOwner = shared?.owner ?? cs;
				const activeId =
					shared?.conversationId ??
					(typeof cs.activeConversationId === "function" ? cs.activeConversationId() : undefined);
				const convId = msg.conversationId || activeId;
				if (shared && convId !== shared.conversationId) return;
				const full = convId ? historyOwner.getMessagesOfConversation?.(convId) : undefined;
				if (convId && full && full.length > 0) {
					windowTap.rehydrate(convId, full, msg.before);
					handled = windowTap.loadEarlier({
						count: msg.count,
						all: msg.all,
						conversationId: convId,
						beforeId: msg.beforeId,
						before: msg.before,
						historyGeneration: msg.historyGeneration,
					});
				}
				if (!handled && (!msg.conversationId || msg.conversationId === activeId)) {
					if (!service.dispatchSharedConversationMessage?.(cid, { type: "get_state" })) respondState(cs, send);
				}
			}
			return;
		}
		const refusal = managedRefusal(msg.type, MANAGED) ?? tabsRefusal(msg.type, TABS);
		if (refusal) {
			// 请求型消息必须回它自己的结果包（notice 只是附加提示），否则等待方永久 loading。
			refuse(msg, { text: refusal, textEn: refusal, error: refusal }, send);
			return;
		}
		const buildPasteCtx = (
			pasteCid: string,
			pasteCs: DispatchSession | undefined,
			pasteSend: (m: ServerMessage) => void,
		) => {
			const cliPasteSettings = sharedStateStore.getSettingsSnapshot(pasteCid);
			return {
				clientId: pasteCid,
				dataDir: DATA_DIR,
				settings: cliPasteSettings,
				send: pasteSend,
				materializeAttachments: (
					attachments: Parameters<typeof materializeNativeCliReferences>[0],
					conversationId?: string,
					pasteText?: string,
				) =>
					materializeNativeCliReferences(attachments, {
						clientId: pasteCid,
						settings: cliPasteSettings,
						dataDir: DATA_DIR,
						pasteText,
						readPage: async (req, signal) => {
							if (!pasteCs?.pageCall) throw new Error("This engine cannot read browser references");
							return pasteCs.pageCall(req, signal, conversationId);
						},
						readConversation: async (source, signal) => {
							if (!pasteCs?.readQuickAskConversation)
								throw new Error("This engine cannot read conversation references");
							return pasteCs.readQuickAskConversation(source, signal);
						},
					}),
			};
		};
		if (
			!cid.startsWith("device-task-") &&
			clientTerminals.handleMessage(
				cid,
				msg,
				msg.type === "terminal_cli_paste"
					? buildPasteCtx(cid, broker()?.getActiveSession() ?? service.get(cid), send)
					: undefined,
			)
		)
			return;
		if (msg.type === "set_cwd" && msg.path) {
			setClientCwd(msg.path);
		}
		if (
			broker() &&
			(msg.type === "prompt" ||
				msg.type === "new_chat" ||
				msg.type === "new_cli_chat" ||
				msg.type === "switch_conversation" ||
				msg.type === "switch_session" ||
				msg.type === "dismiss_conversation" ||
				msg.type === "stop_subagent" ||
				msg.type === "rename_conversation" ||
				msg.type === "pin_conversation" ||
				msg.type === "delete_session" ||
				msg.type === "delete_project_sessions" ||
				msg.type === "rename_session" ||
				msg.type === "pin_session" ||
				msg.type === "list_sessions" ||
				msg.type === "search_sessions" ||
				msg.type === "set_cwd" ||
				msg.type === "remove_project" ||
				msg.type === "rename_project")
		) {
			void broker()!
				.routeMessage(msg)
				.then(({ handled, targetCs, targetService, rewrittenMsg }) => {
					if (!handled && targetCs && !closed()) dispatchToSession(rewrittenMsg ?? msg, targetCs, targetService);
				})
				.catch((err) => {
					if (closed()) return;
					const message = err instanceof Error ? err.message : String(err);
					send({
						type: "notice",
						level: "error",
						text: `操作失败：${message}`,
						textEn: `Operation failed: ${message}`,
					});
					if (msg.type === "switch_session" && (msg.path || msg.sessionId)) {
						send({
							type: "transition_progress",
							kind: "session",
							target: msg.path || msg.sessionId || "",
							phase: "error",
							progress: 100,
							text: `会话加载失败：${message}`,
							textEn: `Failed to load session: ${message}`,
						});
					} else if (msg.type === "switch_conversation" && msg.id) {
						send({
							type: "transition_progress",
							kind: "conversation",
							target: msg.id,
							phase: "error",
							progress: 100,
							text: `切换对话失败：${message}`,
							textEn: `Failed to switch conversation: ${message}`,
						});
					} else if (msg.type === "set_cwd" && msg.path) {
						send({
							type: "transition_progress",
							kind: "cwd",
							target: msg.path,
							phase: "error",
							progress: 100,
							text: `切换工作区失败：${message}`,
							textEn: `Failed to switch workspace: ${message}`,
						});
					}
				});
			return;
		}
		dispatchToSession(msg, cs);
	};
}

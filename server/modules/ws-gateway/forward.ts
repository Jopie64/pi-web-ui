/**
 * 客户端消息转发：本地命令之外的消息交给当前会话 / 共享会话 / 跨引擎路由。
 *
 * 从 server/modules/ws-gateway/index.ts 拆出（见 design/2026-12-17-ws-gateway-split.md）。
 * 无状态工厂直接 import；连接级状态由 ForwardLink 注入，clientId / closed 必须实时读取。
 */
import { findEngineHoldingClient } from "../../engine-owner-route.js";
import {
	handleBgServerMessage,
	handleFileMessage,
	handleInteractiveResponseMessage,
	handleModelAndProviderMessage,
	handlePlanAndGoalMessage,
	handlePresetAndDshMessage,
	handleRemoteSshMessage,
	handleScheduleMessage,
	handleScmMessage,
	handleSessionLifecycleMessage,
	handleSettingsMessage,
	handleTerminalMessage,
} from "../../dispatch-domain-handlers.js";
import { handleCanvasMessage } from "../../canvas/canvas-dispatch.js";
import { handleCanvasTriggerMessage } from "../../canvas/canvas-trigger-dispatch.js";
import { handleHostBackgroundTaskMessage } from "../../background-task-service.js";
import { handlePluginMessage } from "../../dispatch-plugin-handlers.js";
import { materializeNativeCliReferences } from "../../native-cli-references.js";
import { probeAllEngines } from "../../engine-probe.js";
import { recordUnknownWsType } from "../../ws-unknown-types.js";
import { resolve } from "node:path";
import type { ClientMessage, ServerMessage } from "../../../shared/protocol.js";
import type { DispatchSession, EngineService } from "../../core/runtime/engine-service.js";
import type { ForwardDeps } from "./index.js";
import { respondState } from "./snapshot.js";

/** 连接级行为端口：由网关注入。 */
export interface ForwardLink {
	send: (msg: ServerMessage) => boolean | void;
	sendShared: (msg: ServerMessage) => void;
	clientId(): string | null;
	closed(): boolean;
	dispatch: (msg: ClientMessage, wireBytes?: number) => void;
	applyDomConsent: (pluginId: string, granted: boolean) => void;
}

export function createForwarder(
	deps: ForwardDeps & ForwardLink,
): (msg: ClientMessage, cs: DispatchSession, targetService?: EngineService) => void {
	const {
		send,
		sendShared,
		clientId,
		closed,
		dispatch,
		applyDomConsent,
		CWD,
		DATA_DIR,
		ORIGIN,
		backgroundTasks,
		broadcastCanvas,
		canvasOrchestrator,
		canvasTriggerRunnerInstance,
		canvasTriggerStore,
		confirmPluginInstallHelper,
		engineHolders,
		findDomConsentById,
		pendingDomConsents,
		pendingPathRequests,
		pendingPermissionRequests,
		pluginInstaller,
		pluginMgr,
		pushPluginGrants,
		pushPluginPermissions,
		reloadPluginsAndPush,
		remoteSshService,
		scheduleQuit,
		scheduler,
		service,
		sharedStateStore,
		wss,
	} = deps;
	return (msg, cs, targetService) => {
		const cid = clientId();
		if (!cid) return;
		const effectiveService = targetService ?? service;
		try {
			if (effectiveService.dispatchSharedConversationMessage?.(cid, msg)) return;
			if (handleInteractiveResponseMessage(msg, cs, effectiveService, cid, send)) return;
			if (handleFileMessage(msg, cs)) return;
			if (handleScmMessage(msg, cs, send)) return;
			if (handleHostBackgroundTaskMessage(msg, cid, send, backgroundTasks)) return;
			if (handleBgServerMessage(msg, cs)) return;
			if (handlePresetAndDshMessage(msg, cs)) return;
			if (handleModelAndProviderMessage(msg, cs)) return;
			const cliPasteClientId = cid;
			const cliPasteSettings = sharedStateStore.getSettingsSnapshot(cliPasteClientId);
			if (
				handleTerminalMessage(msg, cs, {
					clientId: cliPasteClientId,
					dataDir: DATA_DIR,
					settings: cliPasteSettings,
					send,
					materializeAttachments: (attachments, conversationId, pasteText) =>
						materializeNativeCliReferences(attachments, {
							clientId: cliPasteClientId,
							settings: cliPasteSettings,
							dataDir: DATA_DIR,
							pasteText,
							readPage: async (req, signal) => {
								if (!cs.pageCall) throw new Error("This engine cannot read browser references");
								return cs.pageCall(req, signal, conversationId);
							},
							readConversation: async (source, signal) => {
								if (!cs.readQuickAskConversation) throw new Error("This engine cannot read conversation references");
								return cs.readQuickAskConversation(source, signal);
							},
						}),
				})
			)
				return;
			if (
				cid &&
				(msg.type === "switch_conversation" ||
					msg.type === "switch_session" ||
					msg.type === "new_chat" ||
					msg.type === "set_cwd")
			) {
				service.closeSharedConversation?.(cid);
			}
			if (handleSessionLifecycleMessage(msg, cs, send, effectiveService, cid)) return;
			if (handlePlanAndGoalMessage(msg, cs)) return;
			if (handleScheduleMessage(msg, scheduler, send)) return;
			if (
				handleCanvasTriggerMessage(msg, send, {
					store: canvasTriggerStore,
					runner: canvasTriggerRunnerInstance,
					broadcast: broadcastCanvas,
				})
			)
				return;
			if (handleRemoteSshMessage(msg, remoteSshService, send)) return;
			if (handleSettingsMessage(msg, cs, send)) return;
			if (handleCanvasMessage(msg, DATA_DIR, canvasOrchestrator, send, { runBase: cs.cwd })) return;
			if (
				handlePluginMessage(msg, {
					pluginMgr,
					pluginInstaller,
					cs,
					clientId: cid,
					send,
					dataDir: DATA_DIR,
					cwd: CWD,
					clients: wss.clients,
					pendingPathRequests,
					pendingPermissionRequests,
					pendingDomConsents,
					findDomConsentById,
					applyDomConsent,
					pushPluginGrants,
					pushPluginPermissions,
					reloadPluginsAndPush,
					confirmPluginInstallHelper,
				})
			)
				return;

			switch (msg.type) {
				case "prompt": {
					if (
						msg.targetConversationId !== undefined &&
						(typeof msg.targetConversationId !== "string" ||
							!msg.targetConversationId ||
							cs.activeConversationId?.() !== msg.targetConversationId)
					) {
						send({
							type: "notice",
							level: "warning",
							text: "发送已取消：目标对话已改变，请重新发送。",
							textEn: "Prompt canceled: the target conversation changed. Please send again.",
						});
						break;
					}
					const hasAttach = Boolean(msg.attachments && msg.attachments.length > 0);
					if (!msg.text?.trim() && !hasAttach) {
						send({
							type: "notice",
							level: "warning",
							text: "发送已忽略：提示词为空且未附带文件或上下文引用。",
							textEn: "Prompt ignored: text is empty and no attachments were provided.",
						});
						break;
					}
					const promptPromise = cs.submitPrompt
						? cs.submitPrompt({
								text: msg.text,
								attachments: msg.attachments,
								queue: msg.queue,
								clientId: msg.clientId,
							})
						: cs.prompt(msg.text, msg.attachments, msg.queue);
					void promptPromise.catch((err: unknown) => {
						// `prompt()` 的前置门禁是直接抛的：不接住就只剩一条 Unhandled Rejection，
						// 用户那边看起来就是「点了发送什么都没发生」。
						send({
							type: "notice",
							level: "error",
							text: `发送失败：${(err as Error)?.message ?? err}`,
							textEn: `Failed to send: ${(err as Error)?.message ?? err}`,
						});
					});
					break;
				}
				case "queue_remove":
					void cs.removeQueued(msg.kind, msg.text, msg.index, msg.id);
					break;
				case "draft_update":
					cs.saveDraft?.(msg.sessionId, msg.text, msg.ts, msg.attachments);
					break;
				case "abort":
					void cs.abort();
					break;
				case "abort_bash":
					void cs.abortBash(msg.conversationId);
					break;
				case "retry_last":
					void cs.retryLast();
					break;
				case "get_state":
					respondState(cs, send, { since: msg.rev });
					break;
				case "get_commands":
					void cs.pushSlashCommands();
					break;
				case "get_tool_info":
					if (typeof cs.getToolInfo === "function") {
						void cs.getToolInfo(msg.name);
					} else {
						send({ type: "tool_info", name: msg.name, found: false, unsupported: true });
					}
					break;
				case "get_tool_prompt":
					if (typeof cs.getToolPrompt === "function") {
						void cs.getToolPrompt(msg.name);
					} else {
						send({ type: "tool_prompt", name: msg.name, found: false, unsupported: true });
					}
					break;
				case "open_shared_conversation": {
					// 只读共享视图在本仓**没有任何引擎实现**（它随老 agent-service 下线，协议与前端入口一直在）。
					// 所以这里不再报「不可用」了事：那句「打开那边的对话」的真实意图是接手（接手后就是普通对话），
					// 路由到同一套持有者引擎口径；接手不了时由它给出可操作的说明。
					if (
						service.openSharedConversation?.(cid, msg.owner, msg.id, sendShared, {
							readOnly: msg.readOnly === true,
						})
					) {
						return;
					}
					const holder = findEngineHoldingClient(engineHolders(), msg.owner, msg.id);
					if (!holder) {
						send({
							type: "notice",
							level: "warning",
							text: "这条对话不在本服务器的任何页面里开着（原生 CLI / 远端设备），只读共享视图暂未提供 —— 请在原窗口查看",
							textEn:
								"That conversation is not open in any page on this server (native CLI / remote device) and read-only shared views are not implemented yet — check it in the original window.",
						});
						return;
					}
					if (msg.readOnly) {
						send({
							type: "notice",
							level: "info",
							text: "只读共享视图暂未提供，已改为由本页接手打开（之后本页就是这条对话的发送方）",
							textEn:
								"Read-only shared views are not implemented; opening it here instead — this page becomes the sender for that conversation.",
						});
					}
					void service.takeOverConversation?.(cid, msg.owner, msg.id);
					return;
				}
				case "open_scheduled_conversation": {
					// 定时任务的对话就是一条普通对话：直接打开（走 switch_session，不再另做
					// 「另一处 / 只读共享」）。打开前服务端会让后台持有方放手，避免两个 writer；
					// 正在跑那一轮则拒绝，等它结束再开。
					const taskId = String(msg.taskId ?? "").trim();
					const owner = `scheduler:${taskId.replace(/[^A-Za-z0-9_-]/g, "") || "task"}`;
					const task = taskId ? scheduler.list().find((t) => t.id === taskId) : undefined;
					const recorded = new Set<string>();
					if (task) {
						for (const h of [task.lastRun, ...task.history]) {
							if (h?.sessionFile) recorded.add(resolve(h.sessionFile));
						}
						if (task.sessionFile) recorded.add(resolve(task.sessionFile));
					}
					const convId = String(msg.conversationId ?? "").trim();
					const live = convId ? service.scheduledConversationFile?.(owner, convId) : undefined;
					// sessionFile 只认该任务运行记录或该任务后台活会话里真的记过的那个（不让这条消息变成任意会话打开器）。
					let sessionFile = String(msg.sessionFile ?? "").trim();
					if (sessionFile) {
						const resolved = resolve(sessionFile);
						const matchesLive = Boolean(live && resolve(live) === resolved);
						if (!recorded.has(resolved) && !matchesLive) sessionFile = "";
					}
					if (!sessionFile && live) {
						sessionFile = live;
					}
					if (!sessionFile && task && convId) {
						for (const h of [task.lastRun, ...task.history]) {
							if (h?.conversationId === convId && h.sessionFile) {
								sessionFile = h.sessionFile;
								break;
							}
						}
						if (!sessionFile && task.conversationId === convId && task.sessionFile) {
							sessionFile = task.sessionFile;
						}
					}
					if (sessionFile) {
						const rel = service.releaseScheduledConversation?.(sessionFile);
						if (rel?.status === "running") {
							if (
								rel.ownerId &&
								rel.conversationId &&
								service.openSharedConversation?.(cid, rel.ownerId, rel.conversationId, sendShared, {
									readOnly: true,
								})
							) {
								return;
							}
							const label = rel.title || task?.name || taskId;
							send({
								type: "notice",
								level: "warning",
								text: `该定时任务正在运行中（「${label}」），请等这一轮结束后再打开`,
								textEn: `This scheduled task is currently running ("${label}"). Wait for the current run to finish before opening.`,
							});
							return;
						}
						// 文件已定位，接下来「打开这条转录」走唯一的路由入口（`dispatch` → broker 跨引擎路由）：
						// 直接拿当前活动引擎的 `cs` 调 `switch_session` 会在页面停在别的引擎（如 keel）时
						// 在错引擎里找 pi 的转录，落得「未能找到目标会话」（定时任务对话看不了）。
						dispatch({ type: "switch_session", path: sessionFile });
						return;
					}
					send({
						type: "notice",
						level: "warning",
						text: "这次运行还没有可打开的对话（既没有存活会话，也没记录会话文件）",
						textEn: "This run has no conversation to open: the live session is gone and no session file was recorded.",
					});
					return;
				}
				case "take_over_conversation":
					if (typeof service.takeOverConversation === "function") {
						void service.takeOverConversation(cid, msg.owner, msg.id);
					} else {
						send({
							type: "notice",
							level: "error",
							text: "当前引擎不支持过户（take over），请用 pi 引擎",
							textEn: "Takeover is not supported by the current engine; use the pi engine.",
						});
					}
					break;
				case "navigate_question":
					if (typeof service.navigateQuestion === "function") void service.navigateQuestion(cid, msg.id, msg.owner);
					break;
				case "peek_elsewhere_question":
					if (typeof service.peekElsewhereQuestion === "function") {
						void service.peekElsewhereQuestion(cid, msg.owner, msg.id);
					} else {
						send({
							type: "notice",
							level: "error",
							text: "当前引擎不支持跨页作答，请用 pi 引擎",
							textEn: "Cross-page answering is not supported by the current engine; use the pi engine.",
						});
					}
					break;
				case "set_locale":
					void service.setLocale(cid, msg.locale);
					break;
				case "check_update":
					void cs.checkUpdate();
					break;
				case "check_updates_all":
					void cs.checkUpdatesAll(msg.force === true);
					void probeAllEngines(true).then((engines) => {
						if (!closed()) send({ type: "engines_status", engines });
					});
					break;
				case "check_plugin_updates":
					if (typeof cs.checkPluginUpdates === "function") {
						void cs.checkPluginUpdates(true, msg.id);
					}
					break;
				case "restart_service": {
					if (!ORIGIN.supervisor) {
						send({
							type: "notice",
							level: "error",
							text: "当前实例不是由 keel 服务启动的（前台运行），无法自动重启；请在终端里重启，或先用 keel server install 安装服务。",
							textEn:
								"This instance runs in the foreground, not as a keel service — nothing would bring it back. Restart it in its terminal, or install the service with `keel server install`.",
						});
						break;
					}
					send({
						type: "notice",
						level: "info",
						text: "正在重启服务…页面会在服务恢复后自动重连，进行中的对话会自动恢复并继续。",
						textEn:
							"Restarting the service… this page reconnects once it is back; running conversations resume automatically.",
					});
					try {
						service.recordInterruptedRuns();
					} catch {}
					setTimeout(() => void scheduleQuit(), 400);
					break;
				}
				default: {
					const raw = (msg as unknown as { type?: unknown }).type;
					const name = typeof raw === "string" ? raw : String(raw);
					const r = recordUnknownWsType(name);
					if (r.warn) console.warn(`[ws] unknown message type "${name}" (x${r.count})`);
					break;
				}
			}
		} catch (err) {
			console.error(`[dispatch error on "${msg.type}"]:`, err);
			if (!closed()) {
				send({
					type: "notice",
					level: "error",
					text: `操作「${msg.type}」执行出错：${err instanceof Error ? err.message : String(err)}`,
					textEn: `Error executing "${msg.type}": ${err instanceof Error ? err.message : String(err)}`,
				});
			}
		}
	};
}

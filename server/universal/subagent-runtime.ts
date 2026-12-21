import { randomUUID } from "node:crypto";
import type { ToolBridgeEngineId, UiMessage, UiTextBlock } from "../../shared/protocol.js";
import { pick, type ServerLang } from "../i18n.js";
import { assertEngineWorkspaceSupported } from "../sandbox-engines.js";
import type { SandboxManager } from "../sandbox-service.js";
import type { SubagentHandoffRecord } from "../subagent-handoff.js";
import { formatSubagentHandoffMessage, recordSubagentHandoff } from "../subagent-handoff.js";
import { shouldAutoNotify, type SubagentNotices } from "../subagent-notices.js";
import type { SettleWakeReason } from "../subagent-settle.js";
import type { SubagentSnapshot, SubagentState, SubagentToolHost } from "../subagents.js";
import { computeWaitCapMs, isSubagentTerminal, subagentTitle } from "../subagents.js";
import { pickTemplatePrompt, type SubagentTemplate, type SubagentTemplatesStore } from "../subagent-templates.js";
import { deriveSubagentActivity } from "../core/runtime/subagent-activity.js";
import { normalizePathKey, type ClientStateStore } from "../client-state.js";
import type { AgentEventSink, AgentTurnMeta, BaseAgentDriver } from "./driver-base.js";
import type { UniversalConversation, UniversalConversationStats } from "./universal-types.js";
import type { UniversalSessionStore } from "./session-store.js";
import type { DriverFactory } from "./universal-service.js";
import { applySubagentModelPolicy } from "../core/runtime/subagent-model-policy.js";
import { planSubagentSpawn, resolveSubagentThinking, subagentSpawnSpecOf } from "./subagent-spawn-plan.js";
import type { UniversalSubagentSpawnSpec } from "./subagent-spawn-plan.js";
import { applyToolCallArgs, closeOrphanToolCalls, makeToolCallBlock } from "./turn-plan.js";

/**
 * 子代理运行态（宿主侧）的宿主端口：只列运行态真正读到的会话成员。
 * UniversalSession 以同名成员实现它，运行态本身不持有会话状态。
 */
export interface SubagentRuntimeHost {
	readonly conversations: Map<string, UniversalConversation>;
	readonly conversationDrivers: Map<string, BaseAgentDriver>;
	readonly subagentTemplates: SubagentTemplatesStore;
	readonly sandboxes: SandboxManager;
	readonly store: UniversalSessionStore;
	readonly stateStore?: ClientStateStore;
	readonly subagentNotices: SubagentNotices;
	readonly engine: ToolBridgeEngineId;
	readonly cwd: string;
	readonly lang: ServerLang;
	readonly disposed: boolean;
	readonly switchingProject: boolean;
	readonly projectGeneration: number;
	readonly activeConvId: string;
	readonly currentModel: string;
	readonly clientId: string;
	readonly driver: BaseAgentDriver;
	readonly driverFactory?: DriverFactory;
	liveSubagentCount(): number;
	emptyStats(): UniversalConversationStats;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	emitConversations(): void;
	flushSnapshot(forceFull?: boolean): void;
	refreshSessions(): void;
	scheduleThrottledSnapshot(forceFull?: boolean): void;
	requestApproval(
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
	): void;
	settleTurnCost(conv: UniversalConversation, driver: BaseAgentDriver, meta: AgentTurnMeta): number;
}

/** 子代理运行态的唯一入口：派发、驱动、停止、等待、交接与通知都从这里走。 */
export interface SubagentRuntime {
	spawnHostSubagent(spec: UniversalSubagentSpawnSpec): Promise<{ convId: string }>;
	spawnSubagent(...args: Parameters<SubagentToolHost["spawnSubagent"]>): Promise<{ convId: string }>;
	getSubagentResult(convId: string): Promise<SubagentSnapshot>;
	stopSubagent(convId: string, failure?: string): Promise<void>;
	waitSubagents(timeoutSeconds?: number, runIds?: string[], callerId?: string): Promise<SubagentSnapshot[]>;
	listSubagents(scope?: "all" | "subagent" | "persistent"): SubagentSnapshot[];
	steerSubagent(convId: string, message: string): Promise<void>;
	continueSubagent(convId: string, message: string): Promise<{ convId: string; resumed: boolean }>;
	detachSubagent(input?: string | { id?: string }): Promise<void>;
	handoffSubagent(fromRunId: string, toRunId: string, payload: string): Promise<void>;
	waitForSubagentChange(ids: string[], opts: { timeoutMs: number; signal?: AbortSignal }): Promise<SettleWakeReason>;
	notifySubagentWaitListeners(): void;
	toSnapshot(conv: UniversalConversation): SubagentSnapshot;
	markNotified(runId: string): void;
	markNotifyFailed(runId: string, reason: string): void;
	handoffs(): readonly SubagentHandoffRecord[];
	stopAll(): Promise<void>;
	dispose(): void;
}

/**
 * Wrap a sink so late callbacks from a superseded turn are dropped.
 *
 * Root-stream callbacks are turn-scoped. Native-subagent and approval callbacks are
 * **connection-scoped**: they must keep flowing after `finalizeTurn` removed the turn,
 * while the ACP connection still owns the conversation (background children). Only the
 * conversation being gone (or the host disposed) ends their reachability.
 *
 * Only *functions* are wrapped: plain data such as `supportsApproval` must pass through
 * unchanged, otherwise `sink.supportsApproval === true` reads as a function and the
 * driver concludes there is no approval channel. The wrapper also has to return the
 * call's value, or async sink methods never resolve.
 */
function guardSink(sink: AgentEventSink, isCurrent: () => boolean, isReachable: () => boolean): AgentEventSink {
	const reachableKeys = new Set<keyof AgentEventSink>([
		"onSubagentSpawned",
		"onSubagentMessage",
		"onSubagentReset",
		"onSubagentClosed",
		"onApprovalRequest",
		"onAskUserQuestions",
	]);
	return new Proxy(sink, {
		get: (target, key: keyof AgentEventSink) => {
			const value = target[key];
			if (typeof value !== "function") return value;
			const allowed = reachableKeys.has(key) ? isReachable : isCurrent;
			return (...args: unknown[]) => {
				if (!allowed()) return undefined;
				return (value as (...args: unknown[]) => unknown).apply(target, args);
			};
		},
	});
}

export function createSubagentRuntime(host: SubagentRuntimeHost): SubagentRuntime {
	const drivers = new Map<string, BaseAgentDriver>();
	let handoffs: SubagentHandoffRecord[] = [];
	const waitListeners = new Set<() => void>();

	function extractOutput(conv: UniversalConversation): string {
		const assistantMsgs = conv.messages.filter((m) => m.role === "assistant");
		const pieces: string[] = [];
		for (const m of assistantMsgs) {
			for (const b of m.content) {
				if (b.type === "text" && typeof (b as UiTextBlock).text === "string") {
					pieces.push((b as UiTextBlock).text);
				}
			}
		}
		return pieces.join("\n").trim();
	}

	function toSnapshot(conv: UniversalConversation): SubagentSnapshot {
		const output = extractOutput(conv);
		const state: SubagentState =
			conv.subagentState ?? (conv.subagentStreaming ? "running" : conv.subagentCanceled ? "canceled" : "done");
		return {
			convId: conv.id,
			type: conv.subagentType ?? "general",
			title: conv.title,
			prompt: conv.subagentPrompt ?? "",
			state,
			streaming: Boolean(conv.subagentStreaming),
			error: conv.subagentError,
			canceled: conv.subagentCanceled,
			messageCount: conv.messages.length,
			// #1199 activity: conv.updatedAt is touched on every sink event, so it can be fresher than the last message timestamp.
			...deriveSubagentActivity(conv.messages, conv.updatedAt),
			model: conv.subagentModel,
			output,
			parentId: conv.subagentParentId,
			persisted: !conv.isEphemeral,
			handoffTo: conv.subagentHandoffTo ? [...conv.subagentHandoffTo] : undefined,
			handoffFrom: conv.subagentHandoffFrom ? [...conv.subagentHandoffFrom] : undefined,
		};
	}

	/**
	 * The driver that owns a native child's ACP connection: the root of its parent chain.
	 * Children are announced on that run's connection, and nested children may sit under
	 * another native child, so walk `subagentParentId` up to the root conversation.
	 */
	function rootDriverForNativeSubagent(conv: UniversalConversation): BaseAgentDriver | undefined {
		let cur: UniversalConversation | undefined = conv;
		const seen = new Set<string>();
		while (cur?.subagentParentId) {
			if (seen.has(cur.id)) return undefined;
			seen.add(cur.id);
			cur = host.conversations.get(cur.subagentParentId);
		}
		if (!cur || cur.isSubagent) return undefined;
		return host.conversationDrivers.get(cur.id) ?? (cur.id === host.activeConvId ? host.driver : undefined);
	}

	function notifyWaitListeners(): void {
		for (const listener of waitListeners) {
			try {
				listener();
			} catch {}
		}
	}

	/**
	 * 子代理收口 → 登记通知。开关、合并、熔断、提交点全在 `subagent-notices.ts`（单源），
	 * 本方法只做「能不能发」的白名单判断：被 stop 的不发，`notifyOnDone:false` 的不发。
	 */
	function notifySettled(conv: UniversalConversation, state: "done" | "failed", error?: string): void {
		const parentId = conv.subagentParentId;
		if (!parentId || conv.subagentCanceled) return;
		if (!shouldAutoNotify(conv.subagentNotifyOnDone)) return;
		host.subagentNotices.announce({
			parentId,
			isDisposed: () => host.disposed,
			item: {
				id: conv.id,
				type: conv.subagentType ?? "general",
				title: conv.title,
				state,
				output: extractOutput(conv),
				...(error ? { error } : {}),
			},
		});
	}

	/**
	 * 宿主派发子代理的唯一实现（一份规格）。`extra`（受限子代理白名单）**接受但不强制**：那是 pi 宿主侧
	 * 工具门的输入，ACP 子会话的工具在引擎进程里。待定口径见 `docs/archive/architecture-universal-cordis.md` §八。
	 */
	async function spawnHostSubagent(spec: UniversalSubagentSpawnSpec): Promise<{ convId: string }> {
		const { prompt, type, cwd, templateName, model, parentId, persist = false, title, notifyOnDone } = spec;
		if (host.switchingProject || host.disposed) throw new Error("Workspace is switching");
		assertEngineWorkspaceSupported(host.sandboxes, cwd, host.engine);
		spec.signal?.throwIfAborted();

		let template: SubagentTemplate | undefined;
		let effectivePrompt = prompt;
		if (templateName) {
			template = host.subagentTemplates.get(templateName);
			if (!template) {
				throw new Error(`Subagent template "${templateName}" not found`);
			}
			if (template.enabled === false) {
				throw new Error(`Subagent template "${templateName}" is disabled`);
			}
			const tplPrompt = pickTemplatePrompt(template, host.lang);
			if (tplPrompt?.trim()) {
				effectivePrompt = `${tplPrompt.trim()}\n\n${prompt}`;
			}
		}

		// 能不能派、要带什么档位：纯函数判定（`subagent-spawn-plan`），这里只负责抛。
		const plan = planSubagentSpawn({
			spec,
			lang: host.lang,
			engine: host.engine,
			template,
			liveCount: host.liveSubagentCount(),
			maxLive: Number(process.env.KEEL_MAX_SUBAGENTS) || 8,
		});
		if (!plan.ok) throw new Error(plan.error);

		const generation = host.projectGeneration;

		const now = Date.now();
		const convId = `subconv-${now}-${randomUUID().slice(0, 8)}`;
		const effectiveParentId = parentId || host.activeConvId;
		const effectiveType = type || "general";
		const effectiveTitle = title ?? subagentTitle(prompt);
		const targetCwd = cwd || host.cwd;

		let subDriver: BaseAgentDriver;
		if (host.driverFactory) {
			subDriver = host.driverFactory(targetCwd);
		} else if ((host.driver.constructor as any) && typeof (host.driver.constructor as any) === "function") {
			try {
				subDriver = new (host.driver.constructor as any)(targetCwd);
			} catch {
				subDriver = host.driver;
			}
		} else {
			subDriver = host.driver;
		}

		const settingsDefaultModel = host.stateStore?.getSettings(host.clientId)?.subagentDefaultModel ?? null;
		const modelPolicy = await applySubagentModelPolicy({
			input: {
				requestedModel: model,
				templateModel: template?.model,
				defaultModel: settingsDefaultModel,
				parentModel: host.currentModel,
			},
			tryApply: async (candidateModel, source) => {
				let modelError: string | undefined;
				if (typeof subDriver.setModel !== "function") {
					modelError = pick(
						host.lang,
						`${subDriver.name} 引擎不支持切换模型`,
						`The ${subDriver.name} engine cannot switch models`,
					);
				} else {
					try {
						await subDriver.setModel(candidateModel);
					} catch (err: unknown) {
						modelError = err instanceof Error ? err.message : String(err);
					}
				}
				if (modelError === undefined) return;
				if (source === "explicit") {
					if (subDriver !== host.driver) {
						try {
							void subDriver.dispose();
						} catch {}
					}
					throw new Error(
						pick(
							host.lang,
							`子代理跑在同一引擎（${host.engine}）上，模型「${candidateModel}」不在它的模型目录里：${modelError}。` +
								`要派给 keel 侧模型，请在 keel 引擎的会话里派发（或用不指定 --model 的本引擎模型）。`,
							`Subagents run on the SAME engine (${host.engine}); model "${candidateModel}" is not in its catalog: ${modelError}. ` +
								`To delegate to a keel-side model, dispatch from a keel-engine conversation (or omit --model to use this engine's model).`,
						),
					);
				}
				throw new Error(modelError);
			},
			onFallbackWarning: (source, failedModel, err) => {
				const reason = err instanceof Error ? err.message : String(err);
				if (source === "default") {
					host.emitNotice(
						"warning",
						`子代理默认模型在当前引擎不可用（将尝试跟随主对话）：${failedModel}（${reason}）`,
						`Subagent default model unavailable on ${host.engine}, falling back to parent: ${failedModel} (${reason})`,
					);
				} else {
					host.emitNotice(
						"warning",
						`子代理继承主对话模型失败（将按引擎默认模型运行）：${failedModel}（${reason}）`,
						`Failed to inherit parent model for subagent, keeping engine default: ${failedModel} (${reason})`,
					);
				}
			},
		});

		const effectiveModel = modelPolicy.appliedModel ?? undefined;

		// 档位必须赶在 sendPrompt 之前落到驱动上（支持集按刚换过的模型算）。
		const thinkingLevel = resolveSubagentThinking(
			plan.thinking,
			subDriver.getSupportedThinkingLevels?.(effectiveModel),
		);
		if (thinkingLevel) subDriver.setThinkingLevel?.(thinkingLevel);

		const subConv: UniversalConversation = {
			id: convId,
			title: effectiveTitle,
			createdAt: now,
			updatedAt: now,
			messages: [
				{
					id: `u-${now}-${randomUUID().slice(0, 6)}`,
					role: "user",
					content: [{ type: "text", text: prompt }],
					timestamp: now,
				},
			],
			isEphemeral: !persist,
			isSubagent: true,
			subagentType: effectiveType,
			subagentPrompt: prompt,
			subagentParentId: effectiveParentId,
			subagentState: "running",
			subagentStreaming: true,
			// 与 pi 引擎同一判据（`shouldAutoNotify`）：不传/true 都通知，`false` 才关。
			subagentNotifyOnDone: shouldAutoNotify(notifyOnDone),
			subagentTemplate: template,
			subagentModel: effectiveModel,
			...(thinkingLevel ? { subagentThinking: thinkingLevel } : {}),
			stats: host.emptyStats(),
		};

		host.conversations.set(convId, subConv);
		if (persist) {
			await host.store.saveConversation(targetCwd, subConv);
		}
		drivers.set(convId, subDriver);

		host.flushSnapshot();
		void host.refreshSessions();

		if (host.disposed || generation !== host.projectGeneration || drivers.get(convId) !== subDriver) return { convId };
		// 派发方（工具侧）可能带着 AbortSignal：取消就停这一条子代理，不误伤同引擎的其它运行。
		spec.signal?.addEventListener(
			"abort",
			() => {
				if (drivers.get(convId) === subDriver) void stopSubagent(convId);
			},
			{ once: true },
		);
		void runSubagent(convId, subDriver, effectivePrompt, targetCwd);

		return { convId };
	}

	async function runSubagent(
		convId: string,
		subDriver: BaseAgentDriver,
		prompt: string,
		cwd: string,
		resumed = false,
	): Promise<void> {
		const conv = host.conversations.get(convId);
		if (!conv) return;
		const generation = host.projectGeneration;
		const isCurrent = () =>
			!host.disposed && generation === host.projectGeneration && drivers.get(convId) === subDriver;

		const now = Date.now();
		const assistantMsgId = `a-${now}-${randomUUID().slice(0, 6)}`;
		let assistantText = "";

		const assistantMsg: UiMessage = {
			id: assistantMsgId,
			role: "assistant",
			content: [],
			timestamp: now,
			model: conv.subagentModel,
		};
		conv.messages.push(assistantMsg);

		const sink: AgentEventSink = {
			// Subagent prompts surface in the PARENT conversation. Without this the driver
			// cannot tell it has a channel (see AgentEventSink.supportsApproval) and the CLI
			// would wait forever on a prompt nobody answers.
			supportsApproval: true,
			onApprovalRequest: (requestId, toolName, params) => {
				const title = conv.title || "子代理";
				// Same rails as the parent: deny when nobody is attached, watchdog for
				// unattended clients, and answer on the subagent's own driver.
				host.requestApproval(requestId, toolName, params, subDriver, {
					idPrefix: `sa-${conv.id}-`,
					reason: `子代理请求执行（${title}）`,
					reasonEn: `Subagent request (${title})`,
					conversationTitle: title,
					// The prompt is answered while the user sits in the parent conversation; `activeConvId`
					// would send the dialog's "jump to conversation" to whatever tab happens to be open.
					conversationId: conv.subagentParentId ?? host.activeConvId ?? undefined,
				});
			},
			onSessionStarted: (sessionId) => {
				conv.driverSessionId = sessionId;
				if (!conv.isEphemeral) host.store.queueWrite(cwd, conv);
			},
			onThinkingDelta: (delta: string) => {
				const lastBlock = assistantMsg.content.at(-1);
				if (lastBlock?.type === "thinking") {
					lastBlock.thinking += delta;
				} else {
					assistantMsg.content.push({ type: "thinking", thinking: delta });
				}
				if (host.activeConvId === convId) {
					// 子代理把 delta **原地**写进已入列的那条消息（不像主回合走 `streamingMessage`）：
					// 增量帧装不下这种变化（`appended` 只会是空的），只能要一帧整包。
					host.scheduleThrottledSnapshot(true);
				}
			},
			onTextDelta: (delta: string) => {
				assistantText += delta;
				const lastBlock = assistantMsg.content[assistantMsg.content.length - 1];
				if (lastBlock && lastBlock.type === "text" && !lastBlock.truncated) {
					(lastBlock as UiTextBlock).text += delta;
				} else {
					assistantMsg.content.push({ type: "text", text: delta });
				}
				if (host.activeConvId === convId) {
					host.scheduleThrottledSnapshot(true);
				}
			},
			onToolStart: (callId: string, toolName: string, args: Record<string, unknown>) => {
				assistantMsg.content.push(makeToolCallBlock(callId, toolName, args));
				if (host.activeConvId === convId) {
					host.scheduleThrottledSnapshot(true);
				}
			},
			onToolArgs: (callId: string, args: Record<string, unknown>) => {
				if (applyToolCallArgs(assistantMsg.content, callId, args) && host.activeConvId === convId) {
					host.scheduleThrottledSnapshot(true);
				}
			},
			onToolEnd: (callId: string, result: { output?: string; error?: string }) => {
				const toolMsg: UiMessage = {
					id: `t-${callId}`,
					role: "toolResult",
					toolCallId: callId,
					content: [{ type: "text", text: result.output ?? result.error ?? "" }],
					isError: Boolean(result.error),
					timestamp: Date.now(),
				};
				conv.messages.push(toolMsg);
				if (host.activeConvId === convId) {
					// 同一个合帧窗口里前面可能已经有过原地追写，所以这里也要求整包。
					host.scheduleThrottledSnapshot(true);
				}
			},
			onTurnComplete: (meta?: AgentTurnMeta) => {
				conv.subagentStreaming = false;
				conv.subagentState = conv.subagentCanceled ? "canceled" : "done";
				conv.updatedAt = Date.now();
				if (meta?.usage && conv.stats) {
					conv.stats.tokens.input += meta.usage.inputTokens ?? 0;
					conv.stats.tokens.output += meta.usage.outputTokens ?? 0;
					conv.stats.tokens.cacheRead += meta.usage.cacheReadTokens ?? 0;
					conv.stats.tokens.cacheWrite += meta.usage.cacheWriteTokens ?? 0;
					conv.stats.tokens.total = conv.stats.tokens.input + conv.stats.tokens.output;
					conv.stats.cost += host.settleTurnCost(conv, subDriver, meta);
				}
				// 落盘前先把中断留下的孤儿 toolCall 补成终态（#1113）：左栏与工卡不能对不上。
				closeOrphanToolCalls(conv, assistantMsg.id);
				if (!conv.isEphemeral) {
					host.store.queueWrite(cwd, conv);
				}
				drivers.delete(convId);
				try {
					void subDriver.dispose();
				} catch {}
				notifyWaitListeners();
				host.flushSnapshot();
				void host.refreshSessions();
				notifySettled(conv, "done");
			},
			onError: (err: Error | string) => {
				const errMsg = typeof err === "string" ? err : err.message;
				conv.subagentError = errMsg;
				conv.subagentStreaming = false;
				conv.subagentState = "done";
				conv.updatedAt = Date.now();
				closeOrphanToolCalls(conv, assistantMsg.id);
				if (!conv.isEphemeral) {
					host.store.queueWrite(cwd, conv);
				}
				drivers.delete(convId);
				try {
					void subDriver.dispose();
				} catch {}
				notifyWaitListeners();
				host.flushSnapshot();
				void host.refreshSessions();
				// 失败也走完成通知（与 pi 引擎同一口径）：父对话拿到原因，而不是一句无声的 done。
				notifySettled(conv, "failed", errMsg);
			},
		};

		try {
			if (!resumed && subDriver.createSession) {
				const sid = await subDriver.createSession();
				conv.driverSessionId = sid;
			}
			if (!isCurrent()) return;
			await subDriver.sendPrompt(prompt, undefined, guardSink(sink, isCurrent, isCurrent));
		} catch (err: unknown) {
			if (!isCurrent()) return;
			const msg = err instanceof Error ? err.message : String(err);
			sink.onError(msg);
		}
	}

	async function stopSubagent(convId: string, failure?: string): Promise<void> {
		const conv = host.conversations.get(convId);
		if (!conv) return;

		// Native (ACP) children have no host-side driver: only the engine can cancel them,
		// and only while the child advertised `capabilities.cancel`.
		if (conv.subagentReadOnly) {
			if (!conv.subagentStreaming) return;
			const sessionId = conv.subagentAcpSessionId ?? "";
			if (!conv.subagentCancelable || !sessionId) {
				host.emitNotice(
					"warning",
					`子代理「${conv.title}」未声明可取消，无法单独停止；请等待它自行结束`,
					`Subagent "${conv.title}" did not advertise cancel support; it cannot be stopped individually.`,
				);
				return;
			}
			const driver = rootDriverForNativeSubagent(conv);
			const cancelled = driver ? await driver.cancelSubagent?.(sessionId) : false;
			if (cancelled) {
				conv.updatedAt = Date.now();
				host.emitNotice(
					"info",
					`已请求停止子代理「${conv.title}」，等待引擎收尾`,
					`Requested stop for subagent "${conv.title}"; waiting for the engine to settle it`,
				);
			} else {
				host.emitNotice(
					"warning",
					`无法停止子代理「${conv.title}」：引擎当前不可取消（能力已撤回或父回合已结束）`,
					`Could not stop subagent "${conv.title}": the engine cannot cancel it right now (capability withdrawn or parent turn ended)`,
				);
			}
			return;
		}

		conv.subagentCanceled = !failure;
		conv.subagentStreaming = false;
		conv.subagentState = failure ? "done" : "canceled";
		if (failure) conv.subagentError = failure;
		conv.updatedAt = Date.now();

		const driver = drivers.get(convId);
		if (driver) {
			drivers.delete(convId);
			try {
				await driver.abort();
				void driver.dispose();
			} catch {}
		}

		notifyWaitListeners();
		host.flushSnapshot();
		void host.refreshSessions();
		if (failure) notifySettled(conv, "failed", failure);
	}

	async function waitSubagents(
		timeoutSeconds?: number,
		runIds?: string[],
		callerId?: string,
	): Promise<SubagentSnapshot[]> {
		const waitCapMs = computeWaitCapMs();
		const requestedMs =
			typeof timeoutSeconds === "number" && timeoutSeconds > 0 ? Math.floor(timeoutSeconds * 1000) : waitCapMs;
		const effectiveTimeoutMs = Math.min(requestedMs, waitCapMs);

		const targetIds =
			runIds && runIds.length > 0
				? new Set(runIds)
				: new Set(
						Array.from(host.conversations.values())
							.filter((c) => c.isSubagent && (!callerId || c.subagentParentId === callerId))
							.map((c) => c.id),
					);

		const checkFinished = (): { finished: boolean; snapshots: SubagentSnapshot[] } => {
			const snapshots: SubagentSnapshot[] = [];
			let allDone = true;
			for (const id of targetIds) {
				const conv = host.conversations.get(id);
				if (!conv) continue;
				const snap = toSnapshot(conv);
				snapshots.push(snap);
				if (!isSubagentTerminal(snap)) {
					allDone = false;
				}
			}
			return { finished: allDone, snapshots };
		};

		const initial = checkFinished();
		if (initial.finished) {
			return initial.snapshots;
		}

		return new Promise<SubagentSnapshot[]>((resolve) => {
			let timer: NodeJS.Timeout | null = null;

			const onUpdate = () => {
				const result = checkFinished();
				if (result.finished) {
					cleanup();
					resolve(result.snapshots);
				}
			};

			const cleanup = () => {
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
				waitListeners.delete(onUpdate);
			};

			timer = setTimeout(() => {
				cleanup();
				const result = checkFinished();
				resolve(result.snapshots);
			}, effectiveTimeoutMs);

			waitListeners.add(onUpdate);
		});
	}

	/**
	 * 通用引擎没有逐运行的结算边沿，只能借用「子代理状态变化」监听：
	 * 唤醒后由等待循环自己重新判定，语义与 pi 引擎一致。
	 */
	function waitForSubagentChange(
		ids: string[],
		opts: { timeoutMs: number; signal?: AbortSignal },
	): Promise<SettleWakeReason> {
		void ids;
		if (opts.signal?.aborted) return Promise.resolve("aborted");
		if (opts.timeoutMs <= 0) return Promise.resolve("timeout");
		return new Promise<SettleWakeReason>((resolve) => {
			let done = false;
			let timer: NodeJS.Timeout | undefined;
			const finish = (reason: SettleWakeReason): void => {
				if (done) return;
				done = true;
				if (timer) clearTimeout(timer);
				waitListeners.delete(onChange);
				opts.signal?.removeEventListener("abort", onAbort);
				resolve(reason);
			};
			const onChange = (): void => finish("changed");
			const onAbort = (): void => finish("aborted");
			timer = setTimeout(() => finish("timeout"), Math.max(1, Math.floor(opts.timeoutMs)));
			timer.unref?.();
			waitListeners.add(onChange);
			opts.signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	async function continueSubagent(convId: string, message: string): Promise<{ convId: string; resumed: boolean }> {
		const conv = host.conversations.get(convId);
		if (!conv || !conv.isSubagent) {
			throw new Error(`Subagent ${convId} not found`);
		}
		if (host.disposed || host.switchingProject) throw new Error("session is disposed");
		if (conv.subagentReadOnly) throw new Error(`Subagent ${convId} is read-only`);
		if (conv.subagentStreaming || drivers.get(convId)) throw new Error(`Subagent ${convId} is still running`);
		const text = typeof message === "string" ? message : String(message ?? "");
		if (!text.trim()) throw new Error("continueSubagent requires a message");
		const targetCwd = conv.cwd ?? host.cwd;
		assertEngineWorkspaceSupported(host.sandboxes, targetCwd, host.engine);
		if (!host.driverFactory) throw new Error("this engine cannot continue a finished subagent");
		const subDriver = host.driverFactory(targetCwd);
		try {
			if (conv.subagentModel && typeof subDriver.setModel === "function") {
				try {
					await subDriver.setModel(conv.subagentModel);
				} catch {}
			}
			// 思考档位必须原样接回：换档位等于换了请求配置（推理强度/缓存都不再命中），
			// 续聊就只能白付一遍钱、拿一份和原来不一样的上下文。
			if (conv.subagentThinking && typeof subDriver.setThinkingLevel === "function") {
				try {
					subDriver.setThinkingLevel(conv.subagentThinking);
				} catch {}
			}
			let resumed = false;
			if (conv.driverSessionId) {
				// 续跑绝不能换线程：有旧引擎会话就必须严格接回（load/resume 失败直接报错，
				// 不回落 session/new —— 否则同一份转录会横跨两个引擎线程，旧上下文全丢还看不出来）。
				if (typeof subDriver.resumeSession !== "function")
					throw new Error(`this engine cannot resume the finished subagent's session ${conv.driverSessionId}`);
				await subDriver.resumeSession(conv.driverSessionId, { strict: true });
				resumed = true;
			}
			conv.cwd = conv.cwd ?? targetCwd;
			const now = Date.now();
			conv.messages.push({
				id: `u-${now}-${randomUUID().slice(0, 6)}`,
				role: "user",
				content: [{ type: "text", text }],
				timestamp: now,
			});
			conv.updatedAt = now;
			conv.subagentStreaming = true;
			conv.subagentState = "running";
			conv.subagentCanceled = false;
			conv.subagentError = undefined;
			// 上一轮已发过的完成通知必须清零：否则 isNoticeSettled 会拦住这一轮的新通知。
			conv.subagentNotifyAt = undefined;
			conv.subagentNotifyError = undefined;
			drivers.set(convId, subDriver);
			host.flushSnapshot();
			void host.refreshSessions();
			void runSubagent(convId, subDriver, text, targetCwd, resumed);
			return { convId, resumed };
		} catch (err) {
			if (drivers.get(convId) === subDriver) drivers.delete(convId);
			try {
				void subDriver.dispose();
			} catch {}
			throw err;
		}
	}

	/**
	 * 脱离父子关系：把一条子代理会话恢复成普通独立会话（清 subagent 标记与父边，
	 * 迁到当前项目的会话桶里，落盘文件仍是同一份消息）。刷新 / 重启后不再挂回父行。
	 */
	async function detachSubagent(input: string | { id?: string } = {}): Promise<void> {
		const id = typeof input === "string" ? input : typeof input?.id === "string" ? input.id : undefined;
		if (!id) {
			host.emitNotice("error", "缺少要脱离的会话 ID", "Missing conversation id to detach");
			return;
		}
		let conv = host.conversations.get(id);
		let oldCwd = conv?.cwd ?? host.cwd;
		if (!conv) {
			try {
				const found = host.store.findConversationById(id);
				if (found) {
					conv = found.conv;
					oldCwd = found.cwd ?? conv.cwd ?? oldCwd;
				}
			} catch {}
		}
		if (!conv) {
			host.emitNotice("error", "找不到该子代理会话", "Subagent conversation not found");
			return;
		}
		if (!conv.isSubagent && !conv.subagentParentId) {
			host.emitNotice("info", "这条会话本来就不在父子关系中", "That conversation is not attached to a parent");
			return;
		}
		if (conv.subagentStreaming || drivers.get(id)) {
			host.emitNotice(
				"warning",
				"子代理还在运行，先等它结束或停止再脱离父子关系",
				"The subagent is still running — wait for it to finish or stop it before detaching",
			);
			return;
		}
		const previous = { ...conv };
		conv.isSubagent = false;
		conv.subagentParentId = undefined;
		conv.subagentType = undefined;
		conv.subagentPrompt = undefined;
		conv.subagentState = undefined;
		conv.subagentStreaming = false;
		conv.subagentNotifyOnDone = undefined;
		conv.subagentCanceled = undefined;
		conv.subagentNotifyAt = undefined;
		conv.subagentError = undefined;
		conv.subagentReadOnly = undefined;
		const newCwd = host.cwd;
		conv.cwd = newCwd;
		conv.updatedAt = Date.now();
		host.conversations.set(id, conv);
		try {
			await host.store.saveConversation(newCwd, conv);
			if (oldCwd && normalizePathKey(oldCwd) !== normalizePathKey(newCwd)) {
				await host.store.deleteConversation(oldCwd, id);
			}
		} catch (error) {
			for (const key of Object.keys(conv)) {
				if (!(key in previous)) delete (conv as unknown as Record<string, unknown>)[key];
			}
			Object.assign(conv, previous);
			const message = error instanceof Error ? error.message : String(error);
			host.emitNotice("error", `脱离父子关系失败：${message}`, `Failed to detach from parent: ${message}`);
			return;
		}
		host.emitConversations();
		host.flushSnapshot();
		void host.refreshSessions();
		host.emitNotice(
			"info",
			"已脱离父子关系，现在是独立会话",
			"Detached from the parent — this is now an independent conversation",
		);
	}

	return {
		spawnHostSubagent,
		async spawnSubagent(...args) {
			return spawnHostSubagent(subagentSpawnSpecOf(...args));
		},
		async getSubagentResult(convId: string): Promise<SubagentSnapshot> {
			const conv = host.conversations.get(convId);
			if (!conv || !conv.isSubagent) {
				throw new Error(`Subagent ${convId} not found`);
			}
			return toSnapshot(conv);
		},
		stopSubagent,
		waitSubagents,
		listSubagents(scope: "all" | "subagent" | "persistent" = "all"): SubagentSnapshot[] {
			const snaps: SubagentSnapshot[] = [];
			for (const conv of host.conversations.values()) {
				if (!conv.isSubagent) continue;
				if (scope === "persistent" && conv.isEphemeral) continue;
				if (scope === "subagent" && !conv.isEphemeral) continue;
				snaps.push(toSnapshot(conv));
			}
			return snaps;
		},
		async steerSubagent(convId: string, message: string): Promise<void> {
			const conv = host.conversations.get(convId);
			if (!conv || !conv.isSubagent) {
				throw new Error(`Subagent ${convId} not found`);
			}
			// 运行中的子代理：消息进消息表（现有行为，不打断本轮）；已收口的：真的续跑一轮。
			if (conv.subagentStreaming || drivers.get(convId)) {
				conv.messages.push({
					id: `u-${Date.now()}-${randomUUID().slice(0, 6)}`,
					role: "user",
					content: [{ type: "text", text: message }],
					timestamp: Date.now(),
				});
				conv.updatedAt = Date.now();
				host.flushSnapshot();
				return;
			}
			await continueSubagent(convId, message);
		},
		continueSubagent,
		detachSubagent,
		async handoffSubagent(fromRunId: string, toRunId: string, payload: string): Promise<void> {
			const fromConv = host.conversations.get(fromRunId);
			const toConv = host.conversations.get(toRunId);
			if (!toConv) {
				throw new Error(`Target subagent ${toRunId} not found`);
			}

			if (fromConv) {
				fromConv.subagentHandoffTo = fromConv.subagentHandoffTo ? [...fromConv.subagentHandoffTo, toRunId] : [toRunId];
			}
			toConv.subagentHandoffFrom = toConv.subagentHandoffFrom
				? [...toConv.subagentHandoffFrom, fromRunId]
				: [fromRunId];

			const record: SubagentHandoffRecord = {
				fromRunId,
				toRunId,
				timestamp: Date.now(),
			};
			handoffs = recordSubagentHandoff(handoffs, record, 50);

			const now = Date.now();
			const fromType = fromConv?.subagentType ?? "peer";
			toConv.messages.push({
				id: `handoff-${now}-${randomUUID().slice(0, 6)}`,
				role: "user",
				content: [{ type: "text", text: formatSubagentHandoffMessage(fromType, fromRunId, payload) }],
				timestamp: now,
			});
			toConv.updatedAt = now;
			host.flushSnapshot();
		},
		waitForSubagentChange,
		notifySubagentWaitListeners: notifyWaitListeners,
		toSnapshot,
		markNotified(runId: string): void {
			const conv = host.conversations.get(runId);
			if (!conv || conv.subagentNotifyAt) return;
			conv.subagentNotifyAt = Date.now();
			conv.subagentNotifyError = undefined;
			if (!conv.isEphemeral) host.store.queueWrite(conv.cwd ?? host.cwd, conv);
		},
		markNotifyFailed(runId: string, reason: string): void {
			const conv = host.conversations.get(runId);
			if (!conv) return;
			conv.subagentNotifyError = reason;
			if (!conv.isEphemeral) host.store.queueWrite(conv.cwd ?? host.cwd, conv);
		},
		handoffs: () => handoffs,
		async stopAll(): Promise<void> {
			for (const id of drivers.keys()) await stopSubagent(id);
		},
		dispose(): void {
			for (const driver of drivers.values()) {
				try {
					void driver.abort();
					void driver.dispose();
				} catch {}
			}
			drivers.clear();
			waitListeners.clear();
		},
	};
}

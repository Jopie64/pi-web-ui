/**
 * 单轮执行器：把 `prompt()` 里的编排段按结论落地。
 *
 * 从 `universal-session.ts` 的 `prompt()` 原样搬出：活跃回合的排队/投递、历史重放等待、
 * 斜杠命令段、新回合的登记、入站副作用、流式面装配与发送。本模块不产出判定：
 * 开场优先级仍由 `planTurnOpen` 决定，入站副作用仍由 `planIngest` 决定，
 * 投递门仍由 `turns/gate.ts` 的 `turnGateOf()` 判定，喂轮仍只走
 * `server/core/runtime/session-turns.ts`（经 `turn-send.ts`）。
 *
 * host 由 `UniversalSession` 传入（它实现了下列全部成员；TS 的 private 可见性
 * 由调用点的 `as unknown as` 桥接，成员名与类上保持一致，方便逐一核对）。
 */
import { randomUUID } from "node:crypto";
import { isDefaultConversationTitle } from "../../shared/session.js";
import type { PlanStep, PromptAttachment, UiMessage } from "../../shared/protocol.js";
import type { ClientStateStore } from "../client-state.js";
import type { PluginRunEvent } from "../plugins.js";
import { createQueuedEntry } from "../queue-utils.js";
import { parseSlash } from "../slash-commands.js";
import type { DiscoveredSkill } from "../skill-discovery.js";
import { startTurnTiming } from "../turn-timing.js";
import { PluginTurnTimer } from "../core/runtime/plugin-run-timing.js";
import type { UniversalSessionStore } from "./session-store.js";
import type { UniversalConversation } from "./universal-types.js";
import type { AgentEventSink, AgentTurnMeta, BaseAgentDriver } from "./driver-base.js";
import { planAfterFailedInject, planIngest, type ActiveUniversalTurn, type TurnOpenPlan } from "./turn-plan.js";
import { runSlashTurn, type UniversalSlashHost } from "./turn-slash.js";
import { sendTurnPrompt, type UniversalTurnSendHost } from "./turn-send.js";
import { createUniversalTurnSink, type UniversalTurnSinkHost } from "./turn-sink.js";
import {
	createAttachmentUiMessages,
	formatPromptWithSkills,
	materializeUploads,
	scanAtMentions,
} from "./universal-attachments.js";

type SinkHost = UniversalTurnSinkHost;
type SendHost = UniversalTurnSendHost;
type SlashHost = UniversalSlashHost;

/** 会话交给执行器的成员面；成员名与 `UniversalSession` 上的一致。 */
export interface UniversalTurnRunHost {
	readonly clientId: string;
	readonly disposed: boolean;
	readonly switchingProject: boolean;
	readonly activeTurns: SinkHost["activeTurns"];
	readonly conversations: { has(id: string): boolean };
	readonly acpReplay: { promises: { get(id: string): Promise<unknown> | undefined } };
	readonly conversationAborts: { has(id: string): boolean };
	readonly sessionDrafts: { delete(id: string): boolean };
	readonly dataDir: string;
	readonly store: SinkHost["store"];
	readonly stateStore?: ClientStateStore;
	readonly lang: SinkHost["lang"];
	readonly currentModel: SinkHost["currentModel"];
	readonly engine: SendHost["engine"];
	readonly onRunEvent?: (event: PluginRunEvent) => void;
	readonly slash: { exec: SlashHost["execSlash"] };
	readonly markerSvc: { buildGuidance(): string };
	readonly internalMcpUrl?: SendHost["internalMcpUrl"];
	readonly parallelPeersProvider?: () => SendHost["parallelPeers"] | undefined;
	readonly claimStore?: SendHost["claimStore"];

	prompt(
		text: string,
		attachments?: PromptAttachment[],
		queue?: boolean,
		targetConv?: UniversalConversation,
		rebuiltContext?: string,
	): Promise<void>;
	steerActiveTurn(
		turn: ActiveUniversalTurn,
		text: string,
		attachments?: PromptAttachment[],
		clientId?: string,
	): Promise<boolean>;
	abortConversation(conversationId: string): Promise<void>;
	flushSnapshot: SinkHost["flushSnapshot"];
	scheduleThrottledSnapshot: SinkHost["scheduleThrottledSnapshot"];
	emitNotice: SinkHost["emitNotice"];
	collectUniversalSkills(cwd: string): Promise<DiscoveredSkill[]>;
	refreshSessions(): void | Promise<void>;
	emitConversations(): void;
	pushProjects(): Promise<unknown>;
	conversationDriver(conv: UniversalConversation): BaseAgentDriver;
	guardSink: SendHost["guardSink"];
	buildInternalMcpTools: SendHost["buildInternalMcpTools"];
	turnContextNoteFor: SendHost["turnContextNoteFor"];
	commitTurnContext: SendHost["commitTurnContext"];
	finalizeTurn: SinkHost["finalizeTurn"];
	emitDelta: SinkHost["emitDelta"];
	scheduleTurnCheckpoint: SinkHost["scheduleTurnCheckpoint"];
	checkpointTurn: SinkHost["checkpointTurn"];
	attachTurnError: SinkHost["attachTurnError"];
	applyContextUsage: SinkHost["applyContextUsage"];
	handleCompactionUpdate: SinkHost["handleCompactionUpdate"];
	handleCompactionSummaryChunk: SinkHost["handleCompactionSummaryChunk"];
	updatePlan: SinkHost["updatePlan"];
	updatePlanMarkdown: SinkHost["updatePlanMarkdown"];
	requestApproval: SinkHost["requestApproval"];
	askUserForConversation: SinkHost["askUserForConversation"];
	acpHost: SinkHost["acpHost"];
	spawnSubagent: SlashHost["spawnSubagent"];
}

/** 活跃回合上的输入：排队或投递（结论来自 `planTurnOpen`）。 */
export interface ActiveTurnInput {
	turn: ActiveUniversalTurn;
	open: Extract<TurnOpenPlan, { kind: "queue-follow-up" } | { kind: "deliver" }>;
	text: string;
	attachments?: PromptAttachment[];
	clientId?: string;
	controllerId?: string;
	isSlash: boolean;
}

/**
 * 执行「排队 / 投递」结论。返回 `true` 表示输入已被消化（排队或插队），
 * 返回 `false` 表示走完了中断重发路径，调用方继续开新一轮。
 */
export async function handleActiveTurnInput(host: UniversalTurnRunHost, input: ActiveTurnInput): Promise<boolean> {
	const { turn, text, attachments } = input;
	if (input.open.kind === "queue-follow-up") {
		const entry = createQueuedEntry(text, { clientId: input.clientId, controllerId: input.controllerId, attachments });
		turn.followUpQueue.push(entry);
		host.emitConversations();
		host.flushSnapshot();
		host.emitNotice(
			"info",
			"已加入排队，将在当前回复生成完成后自动发送",
			"Queued — will send after current response settles",
		);
		return true;
	}
	// 三件副作用：真注入、入插队队列、或中断重发。
	let effectivePlan = input.open.delivery;
	let turnStillActive = true;
	if (effectivePlan === "inject") {
		if (await host.steerActiveTurn(turn, text, attachments, input.clientId)) return true;
		// 注入没成：如果 await 期间原回合已经自然收口，不再对已结束回合 abort，直接顺延开新一轮。
		turnStillActive = host.activeTurns.get(turn.conv.id) === turn;
		if (turnStillActive) {
			effectivePlan = planAfterFailedInject(turn, input.isSlash);
		}
	}
	if (!turnStillActive) return false;
	if (effectivePlan === "enqueue-steer") {
		const entry = createQueuedEntry(text, { clientId: input.clientId, controllerId: input.controllerId, attachments });
		turn.steeringQueue.push(entry);
		host.emitConversations();
		host.flushSnapshot();
		host.emitNotice(
			"info",
			"工具执行中：已插队，将在当前工具结束后立即处理",
			"Tool running: steered — will run right after current tool finishes",
		);
		return true;
	}
	host.emitNotice(
		"info",
		"正在插队，中断当前生成并提交新问题...",
		"Steering: aborting current turn and submitting prompt...",
	);
	await host.abortConversation(turn.conv.id);
	return false;
}

/** 没有活跃回合（或投递已走完）之后的开场：重放等待、斜杠段、登记检查、开新一轮。 */
export interface ContinueTurnInput {
	text: string;
	attachments?: PromptAttachment[];
	queue?: boolean;
	targetConv: UniversalConversation;
	targetCwd: string;
	rebuiltContext: string;
	clientId?: string;
	controllerId?: string;
}

export async function continueUniversalTurn(host: UniversalTurnRunHost, input: ContinueTurnInput): Promise<void> {
	const { targetConv, targetCwd, text, attachments, queue, rebuiltContext, clientId, controllerId } = input;
	// A historical conversation may still be replaying its native children; the
	// transient ACP run owns the driver, so wait instead of failing "already running".
	const pendingReplay = host.acpReplay.promises.get(targetConv.id);
	if (pendingReplay) {
		try {
			await pendingReplay;
		} catch {}
		if (host.disposed || host.conversationAborts.has(targetConv.id)) return;
	}

	const slash = parseSlash(text);
	if (slash) {
		const handled = await runSlashTurn(
			{
				lang: host.lang,
				emitNotice: (level, notice, noticeEn) => host.emitNotice(level, notice, noticeEn),
				spawnSubagent: (prompt, type, cwd, templateName, model, parentId, persist) =>
					host.spawnSubagent(prompt, type, cwd, templateName, model, parentId, persist),
				saveConversation: (cwd, conv) => host.store.saveConversation(cwd, conv),
				flushSnapshot: () => host.flushSnapshot(),
				collectSkills: (cwd) => host.collectUniversalSkills(cwd),
				reenterPrompt: (next, nextAttachments, nextQueue, conv, context) =>
					host.prompt(next, nextAttachments, nextQueue, conv, context),
				handlesNativeSlash: (name) => host.conversationDriver(targetConv).handlesNativeSlashCommand?.(name) ?? false,
				execSlash: (name, args) => host.slash.exec(name, args),
			},
			{ text, slash, attachments, queue, targetConv, targetCwd, rebuiltContext },
		);
		if (handled) return;
	}

	if (
		host.switchingProject ||
		host.disposed ||
		host.conversationAborts.has(targetConv.id) ||
		host.activeTurns.has(targetConv.id)
	)
		return;
	if (typeof host.stateStore?.remember === "function") host.stateStore.remember(host.clientId, targetCwd);
	void host.pushProjects().catch(() => {});
	await runUniversalTurn(host, { targetConv, targetCwd, text, attachments, rebuiltContext, clientId, controllerId });
}

interface RunTurnInput {
	targetConv: UniversalConversation;
	targetCwd: string;
	text: string;
	attachments?: PromptAttachment[];
	rebuiltContext: string;
	clientId?: string;
	controllerId?: string;
}

async function runUniversalTurn(host: UniversalTurnRunHost, input: RunTurnInput): Promise<void> {
	const { targetConv, targetCwd, text, attachments, rebuiltContext, clientId, controllerId } = input;
	const driver = host.conversationDriver(targetConv);
	const runId = `ur-${randomUUID()}`;
	const turn: ActiveUniversalTurn = {
		conv: targetConv,
		cwd: targetCwd,
		driver,
		streamingMessage: null,
		streamingThinking: "",
		streamingText: "",
		streamingBlockRaw: "",
		markerText: "",
		steeringInFlight: false,
		pendingToolResults: [],
		steeringQueue: [],
		followUpQueue: [],
		pendingToolCalls: 0,
		runId,
		controllerId: controllerId ?? host.clientId,
		turnTimer: new PluginTurnTimer((event) => host.onRunEvent?.(event), {
			conversationId: targetConv.id,
			clientId: host.clientId,
			sessionId: targetConv.driverSessionId,
		}),
		abortController: new AbortController(),
		manualCompact: /^\/compact(?:\s|$)/i.test(text.trim()),
	};
	host.activeTurns.set(targetConv.id, turn);
	startTurnTiming(targetConv);
	const conv = targetConv;
	const isCurrent = () => host.activeTurns.get(conv.id) === turn && !host.disposed;
	// Reachability for native-subagent traffic is **connection-scoped**, not turn-scoped:
	// a background child may keep running after `finalizeTurn` removed the turn. It only
	// requires that the conversation (and the host) is still alive.
	const isReachable = () => !host.disposed && host.conversations.has(conv.id);
	const now = Date.now();

	try {
		const ingested = await ingestUniversalTurn(host, {
			text,
			attachments,
			rebuiltContext,
			clientId,
			turn,
			now,
			isCurrent,
		});
		if (!ingested) return;
		await streamAndSendTurn(host, { conv, turn, now, isCurrent, isReachable, ...ingested });
	} catch (err) {
		if (!isCurrent()) return;
		host.finalizeTurn(turn);
		host.emitNotice("error", String(err), String(err));
	}
}

interface IngestInput {
	text: string;
	attachments?: PromptAttachment[];
	rebuiltContext: string;
	/** 发起这条提示词的客户端幂等键：落到 user 消息上供前端精确收口（#1229）。 */
	clientId?: string;
	turn: ActiveUniversalTurn;
	now: number;
	isCurrent(): boolean;
}

interface IngestedTurn {
	finalPrompt: string;
	effectiveAttachments: ReturnType<typeof materializeUploads>;
	effectiveRebuiltContext: string;
}

async function ingestUniversalTurn(host: UniversalTurnRunHost, input: IngestInput): Promise<IngestedTurn | null> {
	const { text, attachments, rebuiltContext, turn, now } = input;
	const conv = turn.conv;
	const driver = turn.driver;
	const availableSkills = await host.collectUniversalSkills(turn.cwd);
	if (!input.isCurrent()) return null;
	const scanResult = scanAtMentions(text, turn.cwd, availableSkills, attachments ?? []);
	const effectiveAttachments = materializeUploads([...(attachments ?? []), ...scanResult.detectedAttachments], {
		clientId: host.clientId,
		dataDir: host.dataDir,
		maxInlineImageBytes: driver.maxInlineImageBytes,
	});
	const finalPrompt = formatPromptWithSkills(text, scanResult.detectedSkills);

	// 入站要落哪些副作用是纯函数的事（`planIngest`）：标题、上下文重建、附件卡、落盘、草稿、广播。
	const ingest = planIngest({
		text,
		messages: conv.messages,
		isDefaultTitle: isDefaultConversationTitle(conv.title),
		isEphemeral: conv.isEphemeral,
		hasDriverSessionId: Boolean(conv.driverSessionId),
		pendingContextRebuild: conv.pendingContextRebuild,
		rebuiltContext,
		attachmentCount: effectiveAttachments.length,
	});
	if (ingest.title !== null) {
		conv.title = ingest.title;
		if (ingest.saveConversation) {
			await host.store.saveConversation(turn.cwd, conv);
		}
		if (ingest.refreshSessions) void host.refreshSessions();
	}

	const effectiveRebuiltContext = ingest.rebuiltContext;
	if (ingest.clearPendingContextRebuild) conv.pendingContextRebuild = false;

	const userMsg: UiMessage = {
		id: `u-${now}-${randomUUID().slice(0, 6)}`,
		...(input.clientId ? { clientId: input.clientId } : {}),
		role: "user",
		content: [{ type: "text", text }],
		timestamp: now,
	};
	conv.messages.push(userMsg);

	if (ingest.appendAttachmentCards) {
		for (const card of createAttachmentUiMessages(effectiveAttachments, now)) {
			conv.messages.push(card);
		}
	}

	conv.updatedAt = now;
	if (ingest.saveConversation) {
		await host.store.saveConversation(turn.cwd, conv);
	}

	if (ingest.clearDraft) host.sessionDrafts.delete(conv.id);
	if (ingest.emitConversations) host.emitConversations();

	if (conv.driverSessionId) {
		await driver.resumeSession(conv.driverSessionId);
		if (!input.isCurrent()) return null;
	} else {
		const sid = await driver.createSession();
		if (!input.isCurrent()) return null;
		conv.driverSessionId = sid;
		if (!conv.isEphemeral) {
			await host.store.saveConversation(turn.cwd, conv);
		}
	}

	return { finalPrompt, effectiveAttachments, effectiveRebuiltContext };
}

interface StreamTurnInput extends IngestedTurn {
	conv: UniversalConversation;
	turn: ActiveUniversalTurn;
	now: number;
	isCurrent(): boolean;
	isReachable(): boolean;
}

/** 装配流式面（assistant 占位、首帧、run_start、计时器、sink）并把提示词交给回合发送。 */
async function streamAndSendTurn(host: UniversalTurnRunHost, input: StreamTurnInput): Promise<void> {
	const { conv, turn, now } = input;
	const driver = turn.driver;
	turn.streamingMessage = {
		id: `a-${now}-${randomUUID().slice(0, 6)}`,
		role: "assistant",
		content: [],
		timestamp: now,
		model: host.currentModel,
	};

	host.flushSnapshot();

	host.onRunEvent?.({
		type: "run_start",
		conversationId: conv.id,
		clientId: host.clientId,
		sessionId: conv.driverSessionId,
		runId: turn.runId,
		at: Date.now(),
	});
	turn.turnTimer.setSessionId(conv.driverSessionId);
	turn.turnTimer.start();

	const sink: AgentEventSink = createUniversalTurnSink(
		{
			currentModel: host.currentModel,
			store: host.store,
			lang: host.lang,
			activeTurns: host.activeTurns,
			acpHost: () => host.acpHost(),
			flushSnapshot: (forceFull) => host.flushSnapshot(forceFull),
			scheduleThrottledSnapshot: (forceFull) => host.scheduleThrottledSnapshot(forceFull),
			emitDelta: (activeTurn, event) => host.emitDelta(activeTurn, event),
			scheduleTurnCheckpoint: (activeTurn) => host.scheduleTurnCheckpoint(activeTurn),
			checkpointTurn: (activeTurn) => host.checkpointTurn(activeTurn),
			finalizeTurn: (activeTurn, meta: AgentTurnMeta | undefined) => host.finalizeTurn(activeTurn, meta),
			attachTurnError: (activeTurn, errText) => host.attachTurnError(activeTurn, errText),
			applyContextUsage: (target, tokens, contextWindow, source) =>
				host.applyContextUsage(target, tokens, contextWindow, source),
			handleCompactionUpdate: (activeTurn, update) => host.handleCompactionUpdate(activeTurn, update),
			handleCompactionSummaryChunk: (activeTurn, chunk) => host.handleCompactionSummaryChunk(activeTurn, chunk),
			updatePlan: (steps: PlanStep[], activeStepId, conversationId) =>
				host.updatePlan(steps, activeStepId, conversationId),
			updatePlanMarkdown: (markdown, conversationId) => host.updatePlanMarkdown(markdown, conversationId),
			emitNotice: (level, notice, noticeEn) => host.emitNotice(level, notice, noticeEn),
			requestApproval: (requestId, toolName, params, targetDriver, opts) =>
				host.requestApproval(requestId, toolName, params, targetDriver, opts),
			askUserForConversation: (conversationId) => host.askUserForConversation(conversationId),
		},
		conv,
		turn,
		{ isReachable: input.isReachable, driver },
	);

	await sendTurnPrompt(
		{
			clientId: host.clientId,
			isDisposed: () => host.disposed,
			engine: host.engine,
			activeTurns: host.activeTurns,
			guardSink: (targetSink, current, reachable) => host.guardSink(targetSink, current, reachable),
			buildGuidance: () => host.markerSvc.buildGuidance(),
			internalMcpUrl: () => host.internalMcpUrl?.(),
			getSettingsSnapshot: () => host.stateStore?.getSettingsSnapshot(host.clientId),
			getSettings: () => host.stateStore?.getSettings(host.clientId),
			buildInternalMcpTools: (conversationId) => host.buildInternalMcpTools(conversationId),
			parallelPeers: (cwd, conversationId, clientId) =>
				host.parallelPeersProvider?.()?.(cwd, conversationId, clientId) ?? [],
			emitNotice: (level, notice, noticeEn) => host.emitNotice(level, notice, noticeEn),
			turnContextNoteFor: (conversationId, noteText) => host.turnContextNoteFor(conversationId, noteText),
			claimStore: () => host.claimStore?.(),
			commitTurnContext: (conversationId, note) => host.commitTurnContext(conversationId, note),
			finalizeTurn: (activeTurn) => host.finalizeTurn(activeTurn),
		},
		{
			conv,
			turn,
			driver,
			sink,
			isCurrent: input.isCurrent,
			isReachable: input.isReachable,
			finalPrompt: input.finalPrompt,
			effectiveAttachments: input.effectiveAttachments,
			effectiveRebuiltContext: input.effectiveRebuiltContext,
		},
	);
}

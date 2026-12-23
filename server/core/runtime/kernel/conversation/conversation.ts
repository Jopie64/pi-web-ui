import { DEFAULT_CONV_TITLE } from "../../agent-formatters.js";
import { normalizeConversationAgentProfile } from "../../agent-profile.js";
import type { ClientId, ConversationId, SessionFile } from "../../contracts/ids.js";
import type { ConversationAgentProfile } from "../../contracts/agent-profile.js";
import type { UiApprovalPolicyState } from "../../../../../shared/protocol.js";
import { isApprovalPolicyEmpty, type ApprovalPolicy } from "../../tool-approval.js";
import { acceptsTurns, transition } from "./phase.js";
import { isRunKind } from "./kind.js";
import { ConversationQueues } from "./queues.js";
import type { ConversationKind, ConversationMeta, ConversationPhase } from "./types.js";

export interface ConversationInit {
	id: ConversationId;
	clientId: ClientId;
	cwd: string;
	kind: ConversationKind;
	createdAt: number;
	title?: string;
	parentId?: ConversationId;
	sessionFile?: SessionFile;
	/** 子会话的转录落点覆盖（缺省按 cwd 算；派发展开时用「跟主会话同一会话文件夹」）。 */
	sessionDir?: string;
	/** 临时对话（老实现 `conv.isEphemeral`）：会话不落盘，`persist_conversation` 才转正。 */
	ephemeral?: boolean;
	botId?: string;
	botName?: string;
	/** 会话级智能体档案（提示词 / 工具白名单 / 技能白名单）；归一化由调用方或聚合方法负责。 */
	agentProfile?: ConversationAgentProfile;
	readOnly?: boolean;
}

/**
 * 「正在压缩上下文」的门态（#1042）。只由会话事件写（`compaction_start` / `compaction_end`），
 * 读它的人只有两个：投递门与快照里的横幅投影。
 */
/** 输入控制权租约：当前这一轮由哪个端点发起（null = 空闲，谁都可以发）。 */
export interface ConversationControl {
	holder: string;
	since: number;
}

export interface ConversationCompaction {
	reason: string;
	startedAt: number;
	/**
	 * `queued` = 已请求、还没真正开始（模型调的 `compact_context` 在回合中间只能登记）；
	 * `running` = 真在压。**两者都关门**，但只有 `running` 上横幅（否则回合尾部就亮起「正在压缩」）。
	 */
	phase: "queued" | "running";
}

import type { ConversationRetry } from "../../contracts/snapshot-view.js";

export type { ConversationRetry };

/**
 * 对话聚合：身份 + 内存相位 + 两条排队。SDK 会话、UI 缓存、终端的持有者不在这里，
 * 它们各自是域；聚合只保证「相位与排队的语义」不被外部随手改写。
 */
export class Conversation {
	readonly meta: ConversationMeta;
	readonly queues = new ConversationQueues();
	private phaseState: ConversationPhase = "idle";
	/** 压缩门态（#1042）：`compaction_start..compaction_end` 之间非空。 */
	private compactionState: ConversationCompaction | null = null;
	/** 自动重试态：`auto_retry_start..auto_retry_end` 之间非空。 */
	private retryState: ConversationRetry | null = null;
	/** 本回合计时（#1054）：`beginTurn` 写 `startedAt`，`endTurn` 写 `finishedAt`；状态栏的每秒计时读它。 */
	private turnTimingState: { startedAt: number; finishedAt?: number } | null = null;
	/** 本对话的审批策略；空策略归一为 `undefined`，判空只认 `isApprovalPolicyEmpty`。 */
	private approvalPolicyState: ApprovalPolicy | undefined;
	/** 输入控制权租约：随本轮开始颁发、随本轮收尾自动释放（同一时刻只有一个输入控制端）。 */
	private controlState: ConversationControl | null = null;
	/** user 消息 id → 提示词幂等键：投影时按投递 FIFO 认领并缓存（#1229）。 */
	private readonly promptClientIds = new Map<string, string>();
	/** 首次投影时已存在的 user 消息 id：历史消息没有幂等键，不能被新投递误认领。 */
	private promptBaseline: Set<string> | null = null;

	constructor(init: ConversationInit) {
		const normalizedAgentProfile = normalizeConversationAgentProfile(init.agentProfile);
		this.meta = {
			id: init.id,
			clientId: init.clientId,
			cwd: init.cwd,
			title: normalizeTitle(init.title),
			kind: init.kind,
			createdAt: init.createdAt,
			lastActiveAt: init.createdAt,
			parentId: init.parentId,
			sessionFile: init.sessionFile,
			sessionDir: init.sessionDir,
			ephemeral: init.ephemeral === true,
			botId: init.botId,
			botName: init.botName,
			...(normalizedAgentProfile ? { agentProfile: normalizedAgentProfile } : {}),
			readOnly: init.readOnly === true ? true : undefined,
		};
	}

	get id(): ConversationId {
		return this.meta.id;
	}

	get phase(): ConversationPhase {
		return this.phaseState;
	}

	get acceptsTurns(): boolean {
		return acceptsTurns(this.phaseState);
	}

	get turnTiming(): { startedAt: number; finishedAt?: number } | null {
		return this.turnTimingState;
	}

	/** 当前输入控制权持有人（空闲时为 null）。 */
	get controller(): ConversationControl | null {
		return this.controlState;
	}

	claimControl(holder: string, now = Date.now()): void {
		const id = String(holder ?? "").trim();
		if (!id) return;
		if (this.controlState?.holder === id) return;
		this.controlState = { holder: id, since: now };
	}

	releaseControl(holder?: string): void {
		if (!this.controlState) return;
		if (holder && this.controlState.holder !== holder) return;
		this.controlState = null;
	}

	beginTurn(now: number): void {
		if (!acceptsTurns(this.phaseState)) throw new ConversationPhaseError(this);
		this.phaseState = transition(this.phaseState, "running");
		this.turnTimingState = { startedAt: now };
		this.touch(now);
	}

	endTurn(now: number): void {
		this.phaseState = transition(this.phaseState, "idle");
		if (this.turnTimingState && this.turnTimingState.finishedAt === undefined) {
			this.turnTimingState = { ...this.turnTimingState, finishedAt: Math.max(now, this.turnTimingState.startedAt) };
		}
		// **回合收尾不是用户编辑**：这一次是引擎把话说完了。若拿它写 `lastEditedAt`，
		// 多个对话同时跑时每个回合结束都会把那一行顶到左栏最上面（顺序自己跳）。
		this.meta.lastActiveAt = now;
		// 一轮收尾 = 输入锁释放：下一条消息谁先到谁拿。
		this.controlState = null;
	}

	/** 退役第一步：立刻不再接新回合（fail-closed），资源释放留给 `finishRetire()`。 */
	retire(): void {
		this.phaseState = transition(this.phaseState, "retiring");
		this.queues.clear();
	}

	finishRetire(): void {
		this.phaseState = transition(this.phaseState, "retired");
	}

	rename(title: string): void {
		this.meta.title = normalizeTitle(title);
	}

	/** 排序/编辑时间只由开始对话（`beginTurn`）写入：改名、打开、回合收尾均不经过这里。 */
	touch(now: number): void {
		this.meta.lastActiveAt = now;
		this.meta.lastEditedAt = Math.max(this.meta.lastEditedAt ?? now, now);
	}

	get ephemeral(): boolean {
		return this.meta.ephemeral === true;
	}

	/** 派发出来的东西（`subagent` / `child`）：家谱、账本、并发、连带关都问它，不问 `kind`。 */
	get isRun(): boolean {
		return isRunKind(this.meta.kind);
	}

	/**
	 * 转正（`persist_conversation`）：从此有转录 —— 快照 / 运行列表 / 行归属都读它。
	 *
	 * **这是「一致性子代理呢」的唯一翻转点**：派发的子代理一转正就是一条派生对话（`child`）。
	 * 不然它就成了「子代理而且有转录」的第三态 —— 那正是 #1135 的根：左栏拿目录里有没有转录判行，
	 * 于是这种对话在子代理行与历史行之间两头不是。`child` 仍然是运行（`isRun`），`get_result` /`wait_all` 不断。
	 */
	promoteToConversation(): void {
		delete this.meta.ephemeral;
		if (this.meta.kind === "subagent") this.meta.kind = "child";
	}

	/** 历史 CLI 转录重开：从默认 `"chat"` 标记为 `"cli"`（不经由 SDK 会话打开）。 */
	markAsCli(): void {
		this.meta.kind = "cli";
	}

	setSessionFile(file: SessionFile | undefined): void {
		if (file) this.meta.sessionFile = file;
		else delete this.meta.sessionFile;
	}

	setBot(botId: string, botName?: string): void {
		this.meta.botId = botId;
		if (botName) this.meta.botName = botName;
	}

	/** 会话级档案唯一写口：`undefined` = 清空（回到跟随全局）。 */
	setAgentProfile(profile?: ConversationAgentProfile): void {
		const normalized = normalizeConversationAgentProfile(profile);
		if (normalized) this.meta.agentProfile = normalized;
		else delete this.meta.agentProfile;
	}

	setReadOnly(readOnly: boolean): void {
		if (readOnly) this.meta.readOnly = true;
		else delete this.meta.readOnly;
	}

	/** 审批策略唯一所有者在本聚合：读出来的就是内部对象（审批回填类别详情时原地改）。 */
	get approvalPolicy(): ApprovalPolicy | undefined {
		return this.approvalPolicyState;
	}
	set approvalPolicy(next: ApprovalPolicy | undefined) {
		this.approvalPolicyState = isApprovalPolicyEmpty(next) ? undefined : next;
	}

	/**
	 * 合并写入（老实现 `ClientSession.setApprovalPolicy` 的状态部分）：`allowAll` 只在给定时覆盖；
	 * `categories` 给定时把已有项裁剪成这组 id（类别详情只由审批结果回填，不从这里造）。
	 * `conversationId` 归调用方解析，进不来聚合。
	 */
	setApprovalPolicy(partial: { allowAll?: boolean; categories?: readonly string[] }): void {
		const current = this.approvalPolicyState;
		const next: ApprovalPolicy = {
			allowAll: partial.allowAll ?? current?.allowAll ?? false,
			categories: new Map(current?.categories ?? []),
		};
		if (partial.categories) {
			const keep = new Set(partial.categories);
			// eslint-disable-next-line unicorn/no-useless-spread -- 快照：循环里会从 map 删项（迭代中改集合）
			for (const key of [...next.categories.keys()]) if (!keep.has(key)) next.categories.delete(key);
		}
		this.approvalPolicy = next;
	}

	/** 出帧投影：空策略返回 `undefined`，组帧时 `undefined` 不出键（旧帧形状不变）。 */
	approvalPolicyView(): UiApprovalPolicyState | undefined {
		const policy = this.approvalPolicyState;
		if (!policy) return undefined;
		return { conversationId: this.id, allowAll: policy.allowAll, categories: [...policy.categories.values()] };
	}

	/** 压缩门态（#1042）：`null` = 没在压缩。 */
	get compaction(): ConversationCompaction | null {
		return this.compactionState;
	}

	/**
	 * 置/清压缩门态，返回「是不是真的变了」。会话事件会重复发（同一轮重试、压缩失败后重压），
	 * 没变的就不该再出一帧。
	 */
	setCompaction(next: ConversationCompaction | null): boolean {
		const before = this.compactionState;
		const same =
			before === null || next === null
				? before === next
				: before.reason === next.reason && before.startedAt === next.startedAt && before.phase === next.phase;
		if (same) return false;
		this.compactionState = next;
		return true;
	}

	/**
	 * UI 横幅的投影：只有 `running` 才可见。`queued` 那段是「已请求、回合收口后才压」——
	 * 把横幅提前到请求时，用户会看到一条从回合尾部一直亮到压缩结束的进度条（旧宿主门同口径）。
	 */
	compactionView(): { reason: string; startedAt: number } | null {
		const gate = this.compactionState;
		return gate?.phase === "running" ? { reason: gate.reason, startedAt: gate.startedAt } : null;
	}

	/**
	 * 投影前登记当前全部 user 消息 id：第一次调用记下历史基线（旧消息永远不认领新投递），
	 * 之后清掉已不在转录里的缓存，避免重问/回退后留下错标。
	 */
	beginPromptProjection(userMessageIds: readonly string[]): void {
		if (this.promptBaseline === null) this.promptBaseline = new Set(userMessageIds);
		if (this.promptClientIds.size === 0) return;
		const alive = new Set(userMessageIds);
		for (const id of this.promptClientIds.keys()) if (!alive.has(id)) this.promptClientIds.delete(id);
	}

	/** 认领这条 user 消息的幂等键：已缓存则复用，否则按投递 FIFO 取最早一条。 */
	claimPromptClientId(messageId: string): string | undefined {
		const known = this.promptClientIds.get(messageId);
		if (known) return known;
		if (this.promptBaseline?.has(messageId)) return undefined;
		const next = this.queues.takeDelivery();
		if (!next?.clientId) return undefined;
		this.promptClientIds.set(messageId, next.clientId);
		return next.clientId;
	}

	/** 自动重试态：`null` = 未在自动重试。 */
	get retry(): ConversationRetry | null {
		return this.retryState;
	}

	/** 置/清自动重试态，返回「是不是真的变了」。 */
	setRetry(next: ConversationRetry | null): boolean {
		const before = this.retryState;
		const same =
			before === null || next === null
				? before === next
				: before.attempt === next.attempt &&
					before.maxAttempts === next.maxAttempts &&
					before.delayMs === next.delayMs &&
					before.errorMessage === next.errorMessage;
		if (same) return false;
		this.retryState = next;
		return true;
	}
}

class ConversationPhaseError extends Error {
	constructor(conv: Conversation) {
		super(`conversation ${conv.meta.id} cannot start a turn in phase ${conv.phase}`);
		this.name = "ConversationPhaseError";
	}
}

export function normalizeTitle(title: string | undefined): string {
	const text = (title ?? "").trim();
	return text || DEFAULT_CONV_TITLE;
}

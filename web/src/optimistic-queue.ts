import type { PromptAttachment, QueuedPromptItem, UiContentBlock, UiMessage, UiState } from "./types";
import { hasSendableContent } from "./composer-gate";
import { removeQueuedByIndexOrText } from "../../shared/queue-utils.js";
import { formatStreamingPrompt, readTextQuote, splitQuotedPrompt } from "../../shared/text-quote.js";

export const OPTIMISTIC_ECHO_TTL_MS = 15_000;
/**
 * 已回执回显的泄漏上限（**不是对账机制**）：压缩期多条消息合并排空时，一条 user 消息只能带一个
 * 幂等键，其余回显等不到自己的 id；服务端静默丢意图也需要一个出口。正常路径靠 clientId 精确收口。
 */
export const OPTIMISTIC_ECHO_QUEUED_TTL_MS = 10 * 60_000;
export const OPTIMISTIC_ECHO_ID_PREFIX = "echo-";

export function makeEchoMessageId(seq: number): string {
	return `${OPTIMISTIC_ECHO_ID_PREFIX}${seq}`;
}

export function isEchoMessageId(id: string | undefined): boolean {
	return typeof id === "string" && id.startsWith(OPTIMISTIC_ECHO_ID_PREFIX);
}

export interface PendingQueueAdd {
	conversationId: string;
	kind: "steer" | "followUp";
	/** 客户端生成的幂等键：对账的唯一依据（服务端队列条目把它原样回显）。 */
	clientId: string;
	rawText: string;
	formattedText: string;
	/** 交接给转录时的基线：`UiMessage` 不带 clientId，这一段只能按正文认领。 */
	baselineUserMsgMatches: number;
	createdAt: number;
	/** 服务端队列第一次出现该 `clientId` 的时刻：此后从队列消失 = 已交付。 */
	confirmedAt?: number;
	item: QueuedPromptItem;
}

export interface PendingQueueRemove {
	conversationId: string;
	kind: "steer" | "followUp";
	/** 目标服务端条目的身份：有 id 用 id，否则用 clientId。 */
	id?: string;
	clientId?: string;
	text: string;
	createdAt: number;
}

export interface PendingPromptEcho {
	conversationId: string;
	/** 发出时的幂等键：`prompt_queued` 回执按它精确标记。 */
	clientId?: string;
	rawText: string;
	messageId: string;
	baselineUserMsgMatches: number;
	createdAt: number;
	/** 服务端回执「这条消息已进队列」的时刻；有值就不再按 15 秒 TTL 回收。 */
	queuedAt?: number;
}

export interface OptimisticQueueTracker {
	adds: PendingQueueAdd[];
	removes: PendingQueueRemove[];
	echoes: PendingPromptEcho[];
	/** 服务端已确认入队、但对应 user 消息尚未在快照落账的桥接项（防止交接瞬间气泡消失）。 */
	bridges?: PendingQueueAdd[];
}

export function createOptimisticQueueTracker(): OptimisticQueueTracker {
	return { adds: [], removes: [], echoes: [], bridges: [] };
}

function bridgesOf(tracker: OptimisticQueueTracker): PendingQueueAdd[] {
	return tracker.bridges ?? [];
}

type QueueEntries = NonNullable<UiState["queue"]["entries"]>;

function queueEntriesOf(queue: UiState["queue"]): QueueEntries {
	return {
		steering: queue.entries?.steering ?? queue.steering.map((text, index) => ({ id: `legacy-steer-${index}`, text })),
		followUp: queue.entries?.followUp ?? queue.followUp.map((text, index) => ({ id: `legacy-follow-${index}`, text })),
	};
}

function removeQueueEntry(
	items: readonly QueuedPromptItem[],
	text: string,
	index?: number,
	id?: string,
): QueuedPromptItem[] {
	const byId = id ? items.findIndex((item) => item.id === id) : -1;
	if (byId >= 0) return [...items.slice(0, byId), ...items.slice(byId + 1)];
	if (typeof index === "number" && index >= 0 && index < items.length && isSameQueuedPrompt(items[index]!.text, text)) {
		return [...items.slice(0, index), ...items.slice(index + 1)];
	}
	const byText = items.findIndex((item) => isSameQueuedPrompt(item.text, text));
	return byText < 0 ? [...items] : [...items.slice(0, byText), ...items.slice(byText + 1)];
}

function escapeXmlAttr(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function formatOptimisticQueuedPrompt(text: string, attachments?: readonly PromptAttachment[]): string {
	const quotes = (attachments ?? [])
		.filter((a) => a.mode === "quote")
		.map((a) => readTextQuote(a.quote))
		.filter((q) => q !== null);
	const imageNames: string[] = [];
	const textAsides: string[] = [];

	for (const att of attachments ?? []) {
		if (att.mode === "quote") continue;
		if (att.imageData) {
			imageNames.push(att.name || "image.png");
			continue;
		}
		if (att.fileData) {
			const name = att.name || "file";
			textAsides.push(`<file path="${escapeXmlAttr(name)}" />`);
			continue;
		}
		if (att.mode === "page") {
			const url = att.path || "";
			const title = att.name || url;
			textAsides.push(`<browser-page url="${escapeXmlAttr(url)}" title="${escapeXmlAttr(title)}"></browser-page>`);
			continue;
		}
		if (att.mode === "canvas") {
			textAsides.push(
				`<canvas-ref id="${escapeXmlAttr(att.path)}" title="${escapeXmlAttr(att.name || att.path)}"></canvas-ref>`,
			);
			continue;
		}
		if (att.mode === "conversation") {
			const title = att.name || att.conversationId || att.sessionPath || "conversation";
			textAsides.push(`<conversation-ref title="${escapeXmlAttr(title)}"></conversation-ref>`);
			continue;
		}
		if (att.mode === "terminal") {
			// 终端引用按 tab 现场解析，预览里只需要一个可读的占位。
			textAsides.push(`<terminal-ref title="${escapeXmlAttr(att.name || att.terminalId || "terminal")}" />`);
			continue;
		}
		if (att.path) {
			const linesAttr = att.lines ? ` lines="${att.lines.start}-${att.lines.end}"` : "";
			textAsides.push(`<file path="${escapeXmlAttr(att.path)}"${linesAttr} />`);
		}
	}

	return formatStreamingPrompt(text, textAsides, quotes, imageNames);
}

export function normalizeQueuedPromptKey(value: string): string {
	const parsed = splitQuotedPrompt(value);
	const body = parsed.text.trim();
	const quoteSig = parsed.quotes.map((q) => `${q.role}:${q.messageId}:${q.text.trim()}`).join("|");
	return `${body}\u0000${quoteSig}`;
}

export function isSameQueuedPrompt(a: string, b: string): boolean {
	if (a === b) return true;
	return normalizeQueuedPromptKey(a) === normalizeQueuedPromptKey(b);
}

export function countMatchingUserMessages(messages: readonly UiMessage[], rawText: string): number {
	const norm = rawText.trim();
	let count = 0;
	for (const msg of messages) {
		if (msg.role !== "user") continue;
		if (isEchoMessageId(msg.id)) continue;
		const textBlock = msg.content.find((b) => b.type === "text") as { type: "text"; text: string } | undefined;
		const msgText = (textBlock?.text ?? "").trim();
		if (msgText === norm) count += 1;
	}
	return count;
}

export function shouldOptimisticallyQueuePrompt(opts: {
	state: UiState | null;
	text: string;
	attachments?: readonly PromptAttachment[];
	queue?: boolean;
	goalReviewing?: boolean;
}): boolean {
	const { state, text, attachments, queue = false, goalReviewing = false } = opts;
	if (!state || !state.isStreaming) return false;
	if (state.delegateMode === true) return false;
	const trimmed = (text ?? "").trim();
	if (!hasSendableContent(trimmed, attachments)) return false;
	if (trimmed.startsWith("/")) return false;
	if (goalReviewing && !queue) return false;
	return true;
}

export function shouldOptimisticallyEchoPrompt(opts: {
	state: UiState | null;
	text: string;
	attachments?: readonly PromptAttachment[];
}): boolean {
	const { state, text, attachments } = opts;
	if (!state || state.isStreaming) return false;
	if (state.delegateMode === true) return false;
	const trimmed = (text ?? "").trim();
	if (!hasSendableContent(trimmed, attachments)) return false;
	if (trimmed.startsWith("/")) return false;
	return true;
}

export function recordOptimisticPromptEcho(
	tracker: OptimisticQueueTracker,
	state: UiState | null,
	opts: {
		text: string;
		attachments?: readonly PromptAttachment[];
		clientId?: string;
		now?: number;
	},
): { tracker: OptimisticQueueTracker; state: UiState | null } {
	const now = opts.now ?? Date.now();
	if (!state || !shouldOptimisticallyEchoPrompt({ state, text: opts.text, attachments: opts.attachments })) {
		return { tracker, state };
	}

	const rawText = (opts.text ?? "").trim();
	const seq = nextEchoSeq(tracker);
	const entry: PendingPromptEcho = {
		conversationId: state.conversationId,
		...(opts.clientId ? { clientId: opts.clientId } : {}),
		rawText,
		messageId: makeEchoId(seq),
		baselineUserMsgMatches: countMatchingUserMessages(state.messages, rawText),
		createdAt: now,
	};
	const echoMessage = buildEchoMessage(entry, now);

	return {
		tracker: { ...tracker, echoes: [...echoesOf(tracker), entry] },
		state: { ...state, messages: [...state.messages, echoMessage] },
	};
}

function echoesOf(tracker: OptimisticQueueTracker): PendingPromptEcho[] {
	return tracker.echoes ?? [];
}

/**
 * 回显气泡该不该按时间回收：未回执的走 15 秒；已回执的只留 10 分钟泄漏上限，
 * 正常由真实 user 消息（带 clientId）落账或错误回滚收掉，压缩再久也不消失。
 */
function echoExpired(echo: PendingPromptEcho, now: number): boolean {
	if (echo.queuedAt === undefined) return now - echo.createdAt >= OPTIMISTIC_ECHO_TTL_MS;
	return now - echo.queuedAt >= OPTIMISTIC_ECHO_QUEUED_TTL_MS;
}

/**
 * 服务端确认「这条消息已排队」（压缩期间）。回显气泡从此不再按 TTL 回收：
 * 它等的是压缩结束时那次真正的落账，而不是几秒钟的确认窗口。
 */
export function markOptimisticPromptEchoQueued(
	tracker: OptimisticQueueTracker,
	conversationId: string,
	clientId: string,
	now = Date.now(),
): OptimisticQueueTracker {
	if (!clientId) return tracker;
	let changed = false;
	const echoes = echoesOf(tracker).map((echo) => {
		if (changed || echo.queuedAt !== undefined) return echo;
		if (echo.conversationId !== conversationId || echo.clientId !== clientId) return echo;
		changed = true;
		return { ...echo, queuedAt: now };
	});
	return changed ? { ...tracker, echoes } : tracker;
}

function nextEchoSeq(tracker: OptimisticQueueTracker): number {
	let max = 0;
	for (const e of echoesOf(tracker)) {
		const n = Number.parseInt(e.messageId.slice(OPTIMISTIC_ECHO_ID_PREFIX.length), 10);
		if (Number.isFinite(n) && n > max) max = n;
	}
	return max + 1;
}

function makeEchoId(seq: number): string {
	return makeEchoMessageId(seq);
}

function buildEchoMessage(entry: PendingPromptEcho, createdAt: number): UiMessage {
	const content: UiContentBlock[] = [];
	if (entry.rawText) content.push({ type: "text", text: entry.rawText });
	return {
		id: entry.messageId,
		role: "user",
		content,
		timestamp: createdAt,
	};
}

export function recordOptimisticQueueAdd(
	tracker: OptimisticQueueTracker,
	state: UiState | null,
	opts: {
		text: string;
		attachments?: readonly PromptAttachment[];
		queue?: boolean;
		clientId?: string;
		goalReviewing?: boolean;
		now?: number;
	},
): { tracker: OptimisticQueueTracker; state: UiState | null } {
	const now = opts.now ?? Date.now();
	if (
		!shouldOptimisticallyQueuePrompt({
			state,
			text: opts.text,
			attachments: opts.attachments,
			queue: opts.queue,
			goalReviewing: opts.goalReviewing,
		}) ||
		!state ||
		// 没有幂等键就不画乐观气泡：气泡只能按 id 兑付，猜不出来不如交给服务端帧。
		!opts.clientId
	) {
		return { tracker, state };
	}

	// 能力位是唯一判据：驱动/适配器协商结果已经落在 `engineCapabilities.steer`（缺省按支持算）。
	// 以前这里还按引擎名特判 `!== "dsh"`，那是能力位出现前的旧知识，留着就会盖掉协商结论。
	const steerSupported = state?.engineCapabilities?.steer !== false;
	const kind: "steer" | "followUp" = opts.queue || !steerSupported ? "followUp" : "steer";
	const formattedText = formatOptimisticQueuedPrompt(opts.text, opts.attachments);
	const rawText = splitQuotedPrompt(formattedText).text.trim();

	const item: QueuedPromptItem = {
		id: `optimistic-${opts.clientId}`,
		clientId: opts.clientId,
		text: formattedText,
		...(opts.attachments?.length ? { attachments: [...opts.attachments] } : {}),
		createdAt: now,
	};
	const addEntry: PendingQueueAdd = {
		conversationId: state.conversationId,
		kind,
		clientId: opts.clientId,
		rawText,
		formattedText,
		baselineUserMsgMatches: countMatchingUserMessages(state.messages, rawText),
		createdAt: now,
		item,
	};
	const entries = queueEntriesOf(state.queue);
	const nextQueue =
		kind === "steer"
			? {
					...state.queue,
					steering: [...state.queue.steering, formattedText],
					entries: { ...entries, steering: [...entries.steering, item] },
				}
			: {
					...state.queue,
					followUp: [...state.queue.followUp, formattedText],
					entries: { ...entries, followUp: [...entries.followUp, item] },
				};

	return {
		tracker: {
			adds: [...tracker.adds, addEntry],
			removes: tracker.removes,
			echoes: echoesOf(tracker),
			bridges: bridgesOf(tracker),
		},
		state: {
			...state,
			queue: nextQueue,
		},
	};
}

export function recordOptimisticQueueRemove(
	tracker: OptimisticQueueTracker,
	state: UiState | null,
	opts: {
		kind: "steer" | "followUp";
		text: string;
		index?: number;
		id?: string;
		now?: number;
	},
): { tracker: OptimisticQueueTracker; state: UiState | null } {
	if (!state) return { tracker, state };
	const now = opts.now ?? Date.now();
	const { kind, text, index, id } = opts;
	const currentList = kind === "steer" ? state.queue.steering : state.queue.followUp;
	const nextList = removeQueuedByIndexOrText(currentList, text, index);
	const currentEntries = queueEntriesOf(state.queue);
	const entriesOfKind = kind === "steer" ? currentEntries.steering : currentEntries.followUp;
	// 撤回也带上身份：优先用调用方给的 id，其次按列表位置/正文找到那条服务端条目。
	const targetEntry =
		(id ? entriesOfKind.find((e) => e.id === id) : undefined) ??
		(typeof index === "number" ? entriesOfKind[index] : undefined) ??
		entriesOfKind.find((e) => isSameQueuedPrompt(e.text, text));
	const nextEntries =
		kind === "steer"
			? { ...currentEntries, steering: removeQueueEntry(currentEntries.steering, text, index, id) }
			: { ...currentEntries, followUp: removeQueueEntry(currentEntries.followUp, text, index, id) };

	const matchesTarget = (a: PendingQueueAdd): boolean =>
		a.conversationId === state.conversationId &&
		a.kind === kind &&
		(targetEntry?.clientId ? a.clientId === targetEntry.clientId : isSameQueuedPrompt(a.formattedText, text));

	const nextAdds = tracker.adds.filter((a) => !matchesTarget(a));
	const nextBridges = bridgesOf(tracker).filter((a) => !matchesTarget(a));

	const targetId = targetEntry?.id ?? id;
	const removeEntry: PendingQueueRemove = {
		conversationId: state.conversationId,
		kind,
		...(targetId ? { id: targetId } : {}),
		...(targetEntry?.clientId ? { clientId: targetEntry.clientId } : {}),
		text,
		createdAt: now,
	};

	const nextQueue =
		kind === "steer"
			? { ...state.queue, steering: nextList, entries: nextEntries }
			: { ...state.queue, followUp: nextList, entries: nextEntries };

	return {
		tracker: {
			adds: nextAdds,
			removes: [...tracker.removes, removeEntry],
			echoes: echoesOf(tracker),
			bridges: nextBridges,
		},
		state: {
			...state,
			queue: nextQueue,
		},
	};
}

export function reconcileOptimisticQueue(
	tracker: OptimisticQueueTracker,
	incomingState: UiState,
	now = Date.now(),
): { tracker: OptimisticQueueTracker; state: UiState } {
	if (tracker.adds.length === 0 && tracker.removes.length === 0 && bridgesOf(tracker).length === 0) {
		return { tracker, state: incomingState };
	}

	const convId = incomingState.conversationId;
	// 乐观账只记当前对话：切走 / 重连后没有可兑的权威帧，留着就是幽灵；重连时服务端队列帧（带 clientId）直接恢复。
	const keptAdds = tracker.adds.filter((a) => a.conversationId === convId);
	const keptRemoves = tracker.removes.filter((r) => r.conversationId === convId);
	const keptBridges = bridgesOf(tracker).filter((a) => a.conversationId === convId);
	const foreignDropped =
		keptAdds.length !== tracker.adds.length ||
		keptRemoves.length !== tracker.removes.length ||
		keptBridges.length !== bridgesOf(tracker).length;

	const steering = [...incomingState.queue.steering];
	const followUp = [...incomingState.queue.followUp];
	const incomingEntries = queueEntriesOf(incomingState.queue);
	const steeringEntries = [...incomingEntries.steering];
	const followUpEntries = [...incomingEntries.followUp];
	let queueMutated = false;

	const listOf = (kind: "steer" | "followUp"): string[] => (kind === "steer" ? steering : followUp);
	const entriesOf = (kind: "steer" | "followUp"): QueuedPromptItem[] =>
		kind === "steer" ? steeringEntries : followUpEntries;

	// 撤回：服务端队列帧里目标身份消失 = 已生效（帧即回执）；还在 = 继续按住，别让旧帧把它闪回来。
	const nextRemoves: PendingQueueRemove[] = [];
	for (const rem of keptRemoves) {
		const entries = entriesOf(rem.kind);
		const at = entries.findIndex(
			(e) =>
				(rem.id !== undefined && e.id === rem.id) ||
				(rem.id === undefined && rem.clientId !== undefined && e.clientId === rem.clientId),
		);
		if (at >= 0) {
			const [entry] = entries.splice(at, 1);
			const textAt = entry ? listOf(rem.kind).indexOf(entry.text) : -1;
			if (textAt >= 0) listOf(rem.kind).splice(textAt, 1);
			queueMutated = true;
			nextRemoves.push(rem);
			continue;
		}
		// 身份对不上（老帧 / 引擎没回 entries）：按正文按住同一条，别让旧帧闪回。
		const list = listOf(rem.kind);
		const textAt = list.findIndex((t) => isSameQueuedPrompt(t, rem.text));
		if (textAt >= 0) {
			list.splice(textAt, 1);
			const entryAt = entries.findIndex((e) => isSameQueuedPrompt(e.text, rem.text));
			if (entryAt >= 0) entries.splice(entryAt, 1);
			queueMutated = true;
			nextRemoves.push(rem);
		}
	}

	const nextAdds: PendingQueueAdd[] = [];
	const nextBridges: PendingQueueAdd[] = [];

	const isLandedInMessages = (add: PendingQueueAdd): boolean => {
		if (incomingState.messages.some((m) => m.role === "user" && m.clientId === add.clientId)) return true;
		const canFallback = !incomingState.messages.some((m) => m.role === "user" && m.clientId);
		return canFallback && countMatchingUserMessages(incomingState.messages, add.rawText) > add.baselineUserMsgMatches;
	};

	const reconcileEntry = (add: PendingQueueAdd): void => {
		const entries = entriesOf(add.kind);
		if (entries.some((entry) => entry.clientId === add.clientId)) {
			// 服务端队列已持有这条：展示源是服务端条目，只记住「曾确认」用于交付交接。
			nextBridges.push(add.confirmedAt === undefined ? { ...add, confirmedAt: now } : add);
			return;
		}
		// 无论是否经过服务端队列（如直接插队注入 / 秒进秒出），只要转录里已经落账就立即核销，
		// 防止队列横幅与用户消息气泡同时出现同一条。
		if (isLandedInMessages(add)) return;
		if (add.confirmedAt !== undefined) {
			// 已确认后从队列消失、转录还没落账：桥接显示，避免交付瞬间闪没；回合已收口 = 被丢弃，不再幽灵。
			if (!incomingState.isStreaming) return;
		} else if (!incomingState.isStreaming) {
			// 从未进过服务端队列且回合已结束 = 服务端没收下。
			return;
		}
		const list = listOf(add.kind);
		list.push(add.formattedText);
		entries.push(add.item);
		queueMutated = true;
		if (add.confirmedAt !== undefined) nextBridges.push(add);
		else nextAdds.push(add);
	};

	// 先处理已入队的桥接项，再处理尚未被服务端确认的新增项，保持原排队顺序。
	for (const bridge of keptBridges) reconcileEntry(bridge);
	for (const add of keptAdds) reconcileEntry(add);

	const bridgesChanged =
		keptBridges.length !== nextBridges.length || nextBridges.some((entry, index) => keptBridges[index] !== entry);
	const trackerChanged =
		foreignDropped ||
		nextAdds.length !== keptAdds.length ||
		nextRemoves.length !== keptRemoves.length ||
		bridgesChanged;
	const nextTracker = trackerChanged
		? { ...tracker, adds: nextAdds, removes: nextRemoves, bridges: nextBridges }
		: tracker;

	if (!queueMutated) {
		return { tracker: nextTracker, state: incomingState };
	}

	return {
		tracker: nextTracker,
		state: {
			...incomingState,
			queue: {
				steering,
				followUp,
				entries: { steering: steeringEntries, followUp: followUpEntries },
			},
		},
	};
}

export function rollbackUnconfirmedOptimisticAdds(
	tracker: OptimisticQueueTracker,
	state: UiState | null,
): { tracker: OptimisticQueueTracker; state: UiState | null } {
	if (!state) return { tracker, state };
	const convId = state.conversationId;
	const toRollback = [...tracker.adds, ...bridgesOf(tracker)].filter((a) => a.conversationId === convId);
	const echoesToRollback = echoesOf(tracker).filter((e) => e.conversationId === convId);
	if (toRollback.length === 0 && echoesToRollback.length === 0) return { tracker, state };

	let steering = [...state.queue.steering];
	let followUp = [...state.queue.followUp];
	const currentEntries = queueEntriesOf(state.queue);
	let steeringEntries = [...currentEntries.steering];
	let followUpEntries = [...currentEntries.followUp];
	for (const item of toRollback) {
		if (item.kind === "steer") {
			steering = removeQueuedByIndexOrText(steering, item.formattedText);
			steeringEntries = removeQueueEntry(steeringEntries, item.formattedText, undefined, item.item.id);
		} else {
			followUp = removeQueuedByIndexOrText(followUp, item.formattedText);
			followUpEntries = removeQueueEntry(followUpEntries, item.formattedText, undefined, item.item.id);
		}
	}

	const echoIds = new Set(echoesToRollback.map((e) => e.messageId));
	const nextMessages = echoIds.size > 0 ? state.messages.filter((m) => !echoIds.has(m.id)) : state.messages;

	return {
		tracker: {
			adds: tracker.adds.filter((a) => a.conversationId !== convId),
			removes: tracker.removes,
			echoes: echoesOf(tracker).filter((e) => e.conversationId !== convId),
			bridges: bridgesOf(tracker).filter((a) => a.conversationId !== convId),
		},
		state: {
			...state,
			queue: {
				steering,
				followUp,
				entries: { steering: steeringEntries, followUp: followUpEntries },
			},
			messages: nextMessages,
		},
	};
}

export function reconcileOptimisticPromptEchoes(
	tracker: OptimisticQueueTracker,
	incomingState: UiState,
	now = Date.now(),
): { tracker: OptimisticQueueTracker; state: UiState } {
	if (echoesOf(tracker).length === 0) return { tracker, state: incomingState };
	if (incomingState.isStreaming) {
		const staleIds = new Set<string>();
		const kept: PendingPromptEcho[] = [];
		for (const e of echoesOf(tracker)) {
			if (echoExpired(e, now)) {
				if (e.conversationId === incomingState.conversationId) staleIds.add(e.messageId);
				continue;
			}
			if (e.conversationId === incomingState.conversationId) staleIds.add(e.messageId);
			else kept.push(e);
		}
		const nextTracker = kept.length === echoesOf(tracker).length ? tracker : { ...tracker, echoes: kept };
		if (staleIds.size === 0) return { tracker: nextTracker, state: incomingState };
		return {
			tracker: nextTracker,
			state: { ...incomingState, messages: incomingState.messages.filter((m) => !staleIds.has(m.id)) },
		};
	}

	const convId = incomingState.conversationId;
	const keptEchoes: PendingPromptEcho[] = [];
	const staleEchoIds = new Set<string>();
	const appendEchoes: UiMessage[] = [];

	for (const echo of echoesOf(tracker)) {
		if (echoExpired(echo, now)) {
			if (echo.conversationId === convId) staleEchoIds.add(echo.messageId);
			continue;
		}
		if (echo.conversationId !== convId) {
			keptEchoes.push(echo);
			continue;
		}
		if (echo.clientId && incomingState.messages.some((m) => m.role === "user" && m.clientId === echo.clientId)) {
			staleEchoIds.add(echo.messageId);
			continue;
		}
		// 有标注的快照只认 id：同文本的另一条落账不能把这条误收。
		const canFallback = !echo.clientId || !incomingState.messages.some((m) => m.role === "user" && m.clientId);
		const serverMatches = countMatchingUserMessages(incomingState.messages, echo.rawText);
		if (canFallback && serverMatches > echo.baselineUserMsgMatches) {
			staleEchoIds.add(echo.messageId);
			continue;
		}
		keptEchoes.push(echo);
		if (!incomingState.messages.some((m) => m.id === echo.messageId)) {
			appendEchoes.push(buildEchoMessage(echo, echo.createdAt));
		}
	}

	const nextTracker =
		keptEchoes.length === echoesOf(tracker).length
			? tracker
			: { adds: tracker.adds, removes: tracker.removes, echoes: keptEchoes, bridges: bridgesOf(tracker) };
	if (staleEchoIds.size === 0 && appendEchoes.length === 0) {
		return { tracker: nextTracker, state: incomingState };
	}

	const messages =
		staleEchoIds.size > 0 ? incomingState.messages.filter((m) => !staleEchoIds.has(m.id)) : [...incomingState.messages];
	const nextState: UiState = {
		...incomingState,
		messages: appendEchoes.length > 0 ? [...messages, ...appendEchoes] : messages,
	};
	return { tracker: nextTracker, state: nextState };
}

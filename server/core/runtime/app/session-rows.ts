/**
 * pi 引擎的**会话行**（P0/P1a）：用新的 `SessionIndex` / `ResidencyRegistry` / `LineageIndex` /
 * `SessionFrame` 把同一批会话投影成 `SessionRow[]`，作为 `session_rows`（`shadow: true`）并行发出。
 *
 * 设计稿 `design/2026-12-22-session-row-unification.md` §5：只加不改 —— 前端暂不渲染这一帧
 * （P1a 只把它存进 `sessionRows`）。与旧双帧并行发出。
 *
 * pi 的身份：**会话 uuid**（`HistoryEntry.id` = 转录文件名里的 uuid）；内存对话没有转录时退回对话 id
 * （`c-N`）。父子边来自转录里的 `keel/subagent-link`（`subagentParentSessionId` / 文件名推导）。
 */
import type { TransportPort } from "../contracts/ports.js";
import type { ElsewhereRunning } from "../../../../shared/protocol.js";
import { type SessionKey, sessionKeyOf } from "../../../../shared/session.js";
import { ResidencyRegistry } from "../../../residency.js";
import { emitSessionFrame } from "../../../session-frame.js";
import { SessionIndex, type SessionRecord, type SessionSource } from "../../../session-index.js";
import type { ConversationFrameFact } from "../domains/history/frame.js";
import type { HistoryEntry } from "../domains/history/list.js";

const UUID_FILE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** 转录文件名 → 会话 uuid（`<ts>_<uuid>.jsonl`；不是这个形状就 `undefined`）。 */
export function piSessionIdFromFile(file: string | undefined): string | undefined {
	if (!file) return undefined;
	return file.match(UUID_FILE)?.[1]?.toLowerCase();
}

/** 内存对话 → 会话 id：有 `sessionId` 用它，有转录路径就取文件名里的 uuid，否则退回对话 id。 */
export function piSessionIdOfFact(fact: Pick<ConversationFrameFact, "id" | "sessionId" | "sessionFile">): string {
	if (fact.sessionId) return fact.sessionId;
	return piSessionIdFromFile(fact.sessionFile) ?? fact.id;
}

export interface PiShadowSessionRowsInput {
	transport: TransportPort;
	/** 这一帧属于哪个项目（`cwd`）。 */
	cwd: string;
	/** 这一轮扫到的历史条目（盘上）。 */
	entries: readonly HistoryEntry[];
	/** 本进程的对话事实（内存）。 */
	facts: readonly ConversationFrameFact[];
	isPinned?: (cwd: string, sessionFile: string) => boolean;
	/** 还有没发出来的历史行（被扫描 `limit` 截过；与旧 `sessions` 帧的 `hasMore` 同源）。 */
	hasMore?: boolean;
	/** 跨端运行列表（别的客户端 / 离线席位正在跑的对话）。 */
	elsewhere?: readonly ElsewhereRunning[];
	/** 活动对话 id（本席位当前对话）。 */
	activeId?: string;
}

function entryParent(entry: HistoryEntry): string | undefined {
	return entry.subagentParentSessionId ?? piSessionIdFromFile(entry.subagentParentSessionFile);
}

/** 把 pi 的一批会话投影成影子行并发出去（`shadow: true`）。 */
export function emitPiShadowSessionRows(input: PiShadowSessionRowsInput): void {
	if (input.transport.isClosed()) return;
	const engine = "pi" as const;
	const keyOf = (id: string): SessionKey => sessionKeyOf(engine, id);
	const project = input.cwd;

	// 驻留句柄：对话 id（`c-N`）→ 会话 id；命中盘上条目时把句柄挂到那一行（过渡字段，P2 删）。
	const handleBySessionId = new Map<string, string>();
	for (const fact of input.facts) handleBySessionId.set(piSessionIdOfFact(fact), fact.id);

	const factBySessionId = new Map<string, ConversationFrameFact>();
	for (const fact of input.facts) factBySessionId.set(piSessionIdOfFact(fact), fact);
	// 对话 id → 会话 id（父对话可能是内存里的 `c-N`，父子边要落在会话 id 上）。
	const sessionIdByConvId = new Map<string, string>();
	for (const fact of input.facts) sessionIdByConvId.set(fact.id, piSessionIdOfFact(fact));
	const factParentOf = (fact: ConversationFrameFact | undefined): SessionKey | undefined =>
		fact?.parentId ? keyOf(sessionIdByConvId.get(fact.parentId) ?? fact.parentId) : undefined;

	const records: SessionRecord[] = input.entries.map((entry) => {
		const fact = factBySessionId.get(entry.id);
		// 父指针单一源：子会话转录里的 `keel/subagent-link`；对话事实只做内存镜像。
		const entryParentId = entryParent(entry);
		const parent = entryParentId ? keyOf(entryParentId) : factParentOf(fact);
		const handleId = handleBySessionId.get(entry.id);
		const factBadges = {
			...(fact?.botId ? { botId: fact.botId } : {}),
			...(fact?.botName ? { botName: fact.botName } : {}),
			...(fact?.nativeCli ? { nativeCliLive: fact.nativeCli } : {}),
		};
		const botBadges = Object.keys(factBadges).length > 0 ? factBadges : undefined;
		return {
			key: keyOf(entry.id),
			project: entry.cwd || project,
			title: entry.title,
			messageCount: entry.messageCount,
			modified: entry.updatedAt,
			...(entry.editedAt !== undefined ? { editedAt: entry.editedAt } : {}),
			...(input.isPinned?.(entry.cwd, entry.sessionFile) ? { pinned: true } : {}),
			...(parent ? { parent, depth: entryParentId ? (entry.subagentDepth ?? 1) : 1 } : {}),
			...(entry.channel || entry.nativeCli || botBadges
				? {
						badges: {
							...(entry.channel ? { channel: entry.channel } : {}),
							...(entry.nativeCli ? { nativeCli: entry.nativeCli } : {}),
							...botBadges,
						},
					}
				: {}),
			address: entry.sessionFile,
			...(handleId ? { handleId } : {}),
			persisted: true,
		};
	});

	const source: SessionSource = { engine, list: () => records };
	const index = new SessionIndex({ sources: [source] });
	const residency = new ResidencyRegistry();

	const diskIds = new Set(input.entries.map((entry) => entry.id));

	for (const fact of input.facts) {
		const id = piSessionIdOfFact(fact);
		const key = keyOf(id);
		residency.open(key);
		if (!diskIds.has(id)) {
			// 内存里有、盘上还没有（空白草稿 / 一次性子代理）→ 草稿行，`persisted: false`。
			const parent = factParentOf(fact);
			index.upsertDraft({
				key,
				project: fact.cwd || project,
				title: fact.title,
				messageCount: fact.messageCount,
				modified: fact.updatedAt ?? 0,
				...(parent ? { parent, depth: 1 } : {}),
				...(fact.sessionFile ? { address: fact.sessionFile } : {}),
				...(fact.botId || fact.botName || fact.nativeCli
					? {
							badges: {
								...(fact.botId ? { botId: fact.botId } : {}),
								...(fact.botName ? { botName: fact.botName } : {}),
								...(fact.nativeCli ? { nativeCliLive: fact.nativeCli } : {}),
							},
						}
					: {}),
				handleId: fact.id,
				persisted: false,
			});
		}
	}

	const factById = new Map<string, ConversationFrameFact>();
	for (const fact of input.facts) factById.set(piSessionIdOfFact(fact), fact);

	emitSessionFrame(
		{
			send: (message) => {
				if (!input.transport.isClosed()) input.transport.send(message);
			},
		},
		{
			project,
			engine,
			index,
			residency,
			...(input.hasMore ? { hasMore: true } : {}),
			...(input.elsewhere !== undefined ? { elsewhere: [...input.elsewhere] } : {}),
			...(input.activeId !== undefined ? { activeId: input.activeId } : {}),
			activity: (key) => {
				const fact = factById.get(key.id);
				if (!fact) return {};
				return {
					...(fact.isStreaming ? { streaming: true } : {}),
					...(fact.completionPending ? { pending: true } : {}),
					// pi 的会话帧只知道「有没有提问」，不带题目原文 → 给空串占位（不是「没提问」）。
					...(fact.hasQuestion ? { question: "" } : {}),
				};
			},
		},
	);
}

/**
 * 通用引擎的**会话行**（P0）：用新的 `SessionIndex` / `ResidencyRegistry` / `LineageIndex` /
 * `SessionFrame` 把同一批会话投影成 `SessionRow[]`，作为 `session_rows`（`shadow: true`）并行发出。
 *
 * 设计稿 §5 P0：只加不改 —— 前端不消费这一帧，它的用途是新旧投影比对（`server/session-frame-shadow.test.ts`）
 * 与灰度观测。与旧双帧并行发出。
 *
 * 已知取舍（P0）：
 * - 这个源没有目录指纹（每次重扫盘）；P3 把 mtime 缓存收到 `UniversalSessionStore` 单入口后再补；
 * - 只带 `activity.streaming` / `activity.question`；未读与「另一处」在 P1 接入（`elsewhere` 需要跨端数据）。
 */
import type { EngineId } from "../../shared/protocol.js";
import { type SessionKey, sessionKeyOf } from "../../shared/session.js";
import { lastUserMessageAt } from "../core/runtime/domains/history/edited-at.js";
import { LineageIndex } from "../lineage.js";
import { ResidencyRegistry } from "../residency.js";
import { emitSessionFrame } from "../session-frame.js";
import { SessionIndex, type SessionRecord, type SessionSource } from "../session-index.js";
import { setUniversalSessionListLimit, type SessionListHost } from "./session-list.js";
import type { UniversalConversation } from "./universal-types.js";

function firstUserText(conv: UniversalConversation): string {
	for (const message of conv.messages) {
		if (message.role !== "user") continue;
		for (const block of message.content) {
			if (block.type === "text" && typeof (block as { text?: unknown }).text === "string") {
				return (block as { text: string }).text;
			}
		}
	}
	return "";
}

/** 把通用引擎的一批会话投影成影子行并发出去（`shadow: true`）。 */
export function emitUniversalShadowSessionRows(host: SessionListHost, engine: EngineId): void {
	const project = host.cwd();
	const keyOf = (id: string): SessionKey => sessionKeyOf(engine, id);

	const toRecord = (conv: UniversalConversation, persisted: boolean, projectOverride?: string): SessionRecord => ({
		key: keyOf(conv.id),
		project: projectOverride ?? conv.cwd ?? project,
		title: conv.title,
		firstMessage: firstUserText(conv) || conv.title,
		messageCount: conv.messages.length,
		modified: conv.updatedAt,
		...(lastUserMessageAt(conv.messages) ? { editedAt: lastUserMessageAt(conv.messages) } : {}),
		pinned: Boolean(conv.pinned),
		...(conv.subagentParentId ? { parent: keyOf(conv.subagentParentId), depth: 1 } : {}),
		...(conv.subagentType || conv.subagentError || conv.subagentReadOnly
			? {
					badges: {
						...(conv.subagentType ? { agentPreset: conv.subagentType } : {}),
						...(conv.subagentError ? { error: conv.subagentError } : {}),
						...(conv.subagentReadOnly ? { readOnly: true } : {}),
					},
				}
			: {}),
		persisted,
	});

	// 一次扫描，两个用途（目录条目 + 血缘分母）：别为了影子帧把项目目录读两遍。
	let snapshot: UniversalConversation[] | undefined;
	const load = (targetCwd: string): UniversalConversation[] =>
		targetCwd === project ? (snapshot ??= host.listConversations(targetCwd)) : host.listConversations(targetCwd);

	// 跨引擎子代理（父是 pi 会话、cwd 在别的项目）：不在本席位当前 cwd 的列表里，也要带进本项目
	// （行归到父行所在项目），否则左栏整条消失 —— 与旧 `emitUniversalConversations` 同一口径。
	// 已知取舍：过渡期它们拿不到 `lineage`（父是 pi 的对话 id，不是本引擎的会话 key）→ flag 下先当顶层行。
	const crossProjectExtras: UniversalConversation[] = [];
	try {
		const have = new Set(load(project).map((conv) => conv.id));
		for (const extra of host.listSubagentConversationsAcrossProjects?.() ?? []) {
			if (have.has(extra.id)) continue;
			if (!extra.isSubagent || !extra.subagentParentId) continue;
			// 只捞「父不在通用引擎里」的（跨引擎）；通用引擎原生子会话归它自己项目管。
			if (/^(uconv-|subconv-)/.test(String(extra.subagentParentId))) continue;
			crossProjectExtras.push(extra);
			have.add(extra.id);
		}
	} catch {}

	const source: SessionSource = {
		engine,
		list: (targetCwd) =>
			targetCwd === project
				? [
						...load(targetCwd).map((conv) => toRecord(conv, true)),
						...crossProjectExtras.map((conv) => toRecord(conv, true, project)),
					]
				: load(targetCwd).map((conv) => toRecord(conv, true)),
	};
	const index = new SessionIndex({ sources: [source] });
	const residency = new ResidencyRegistry();
	const lineage = new LineageIndex();

	const disk = load(project);
	const diskIds = new Set(disk.map((conv) => conv.id));
	for (const conv of disk) {
		if (conv.subagentParentId) lineage.setEdge(keyOf(conv.id), keyOf(conv.subagentParentId), 1);
	}
	for (const conv of host.conversations().values()) {
		residency.open(keyOf(conv.id));
		// 内存里有、盘上没有 → 草稿行（空白对话 / 一次性子代理），`persisted: false`。
		if (!diskIds.has(conv.id)) index.upsertDraft(toRecord(conv, false));
		if (conv.subagentParentId) lineage.setEdge(keyOf(conv.id), keyOf(conv.subagentParentId), 1);
	}

	const questionByConversation = new Map(host.questions().map((question) => [question.conversationId, question]));
	const defaultTitle = host.lang() === "zh" ? "新对话" : "New chat";

	emitSessionFrame(host, {
		project,
		index,
		residency,
		lineage,
		// 与旧 `sessions` 帧同一分页口径：一帧最多带列表条数（默认 200），别把上千行全推给客户端。
		limit: setUniversalSessionListLimit(host, project),
		activity: (key) => {
			const conv = host.conversations().get(key.id);
			const question = questionByConversation.get(key.id);
			return {
				...(conv && host.isStreaming(conv) ? { streaming: true } : {}),
				...(question ? { question: question.questions[0]?.question ?? "" } : {}),
			};
		},
		displayName: (record) => record.title.trim() || defaultTitle,
	});
}

/**
 * 会话行出帧（`SessionFrame`）：把 (目录条目 × 驻留 × 血缘 × 运行态) 合成 `SessionRow[]`，一帧发出。
 *
 * 设计稿 §2.4：这是**唯一**出帧点。P0 阶段以**影子帧**（`session_rows` + `shadow: true`）与旧的
 * `conversations` + `sessions` 并行发出，前端不消费，只用于新旧投影比对（`session-frame-shadow.test.ts`）。
 */
import type { ElsewhereRunning, EngineId, ServerMessage } from "../shared/protocol.js";
import type { SessionActivity, SessionKey, SessionLineage, SessionRow } from "../shared/session.js";
import { normalizePathKey } from "./client-state.js";
import type { LineageIndex } from "./lineage.js";
import type { ResidencyRegistry } from "./residency.js";
import type { SessionIndex, SessionRecord } from "./session-index.js";

const UUID_FILE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export interface SessionFrameInput {
	project: string;
	/** 本帧所属引擎：用于只把同一引擎的 `elsewhere` 条目合进本帧，避免多引擎重复。 */
	engine?: EngineId;
	index: SessionIndex;
	residency: ResidencyRegistry;
	/** 血缘边表；缺省 = 用 `index.lineage()`（目录条目 `parent` 反查，单一推导点）。 */
	lineage?: LineageIndex;
	/** 运行态叠加（引擎提供）；缺省 = 空闲。 */
	activity?: (key: SessionKey) => SessionActivity | undefined;
	/** 显示名解析（与既有 `resolveUniversalSessionDisplayName` 同口径）；缺省回落 `title`。 */
	displayName?: (record: SessionRecord) => string | undefined;
	/** 一帧最多带多少行（与旧 `sessions` 帧的分页口径一致）；缺省 = 不截断。 */
	limit?: number;
	/** 还有没发出来的行（被 `limit` 截过）：与旧 `sessions` 帧的 `hasMore` 同一口径。 */
	hasMore?: boolean;
	/** 跨端运行列表（别的客户端 / 离线席位正在跑的对话）。 */
	elsewhere?: readonly ElsewhereRunning[];
	/** 活动对话 id（本席位当前对话）。 */
	activeId?: string;
}

const DEFAULT_DISPLAY_NAME = "新对话";

function lineageOf(lineage: LineageIndex | undefined, key: SessionKey): SessionLineage | undefined {
	if (!lineage) return undefined;
	const parent = lineage.parentOf(key);
	const childCount = lineage.childCount(key);
	if (!parent && childCount === 0) return undefined;
	return {
		...(parent ? { parent } : {}),
		depth: lineage.depthOf(key),
		childCount,
	};
}

export function buildSessionRows(input: SessionFrameInput): SessionRow[] {
	const records = input.index.list(input.project);
	const limited = input.limit !== undefined && input.limit >= 0 ? records.slice(0, input.limit) : records;
	const lineageIndex = input.lineage ?? input.index.lineage();
	const rows: SessionRow[] = limited.map((record) => {
		const activity = input.activity?.(record.key) ?? {};
		const lineage = lineageOf(lineageIndex, record.key);
		const badges = record.badges;
		return {
			key: record.key,
			project: record.project || input.project,
			title: record.title,
			displayName: input.displayName?.(record) ?? (record.title.trim() || DEFAULT_DISPLAY_NAME),
			firstMessage: record.firstMessage ?? "",
			messageCount: record.messageCount,
			modified: record.modified,
			...(record.editedAt !== undefined ? { editedAt: record.editedAt } : {}),
			pinned: Boolean(record.pinned),
			...(record.address ? { address: record.address } : {}),
			...(record.handleId ? { handleId: record.handleId } : {}),
			persisted: record.persisted,
			...(record.ephemeral ? { ephemeral: true } : {}),
			resident: input.residency.has(record.key),
			activity,
			...(lineage ? { lineage } : {}),
			...(badges ? { badges } : {}),
		};
	});

	if (!input.elsewhere || input.elsewhere.length === 0) return rows;

	const targetProjectKey = normalizePathKey(input.project);
	const byId = new Map<string, SessionRow>();
	const byAddress = new Map<string, SessionRow>();
	const byTitle = new Map<string, SessionRow>();
	for (const row of rows) {
		byId.set(row.key.id.toLowerCase(), row);
		if (row.address) byAddress.set(normalizePathKey(row.address), row);
		if (row.title && !byTitle.has(row.title)) byTitle.set(row.title, row);
	}

	const seenKeys = new Set<string>();
	const synthetic: SessionRow[] = [];
	const rowByElsewhere = new Map<ElsewhereRunning, SessionRow>();
	const childParentRef = new Map<SessionRow, { owner?: string; parentId: string }>();

	for (const w of input.elsewhere) {
		if (!w.cwd || normalizePathKey(w.cwd) !== targetProjectKey) continue;
		const wEngine = w.engine ?? "pi";
		if (input.engine && wEngine !== input.engine) continue;

		const fileKey = w.sessionFile ? normalizePathKey(w.sessionFile) : undefined;
		const fileSid = w.sessionFile ? w.sessionFile.match(UUID_FILE)?.[1]?.toLowerCase() : undefined;
		const matched =
			(fileKey ? byAddress.get(fileKey) : undefined) ??
			(fileSid ? byId.get(fileSid) : undefined) ??
			(w.convId ? byId.get(w.convId.toLowerCase()) : undefined) ??
			(!w.sessionFile && w.independent !== false ? byTitle.get(w.title) : undefined);

		if (matched) {
			// 本端已有对应行时不另造重复行；但仍如实标出「另一处」持有关系，且不写对方的局部 convId（如 c-1）到 handleId。
			matched.activity = {
				...matched.activity,
				...(w.isStreaming ? { streaming: true } : {}),
				...(w.hasQuestion ? { question: matched.activity.question ?? w.questionTitle ?? "" } : {}),
				...(w.owner ? { elsewhere: w.owner } : {}),
				...(w.ownerOffline ? { elsewhereOffline: true } : {}),
			};
			if (w.channel && !matched.badges?.channel) {
				matched.badges = { ...matched.badges, channel: w.channel };
			}
			rowByElsewhere.set(w, matched);
			continue;
		}

		const dedupKey = w.convId
			? `conv:${w.owner}:${w.convId}`
			: fileKey
				? `file:${fileKey}`
				: `title:${targetProjectKey}\0${w.title}`;
		if (seenKeys.has(dedupKey)) continue;
		seenKeys.add(dedupKey);

		const stableId =
			w.sessionId ||
			(fileKey ? fileKey : undefined) ||
			(w.owner && w.convId ? `elsewhere:${w.owner}:${w.convId}` : `elsewhere:${targetProjectKey}:${w.title}`);

		const row: SessionRow = {
			key: { engine: wEngine, id: stableId },
			handleId: stableId,
			project: w.cwd,
			title: w.title,
			displayName: w.title.trim() || DEFAULT_DISPLAY_NAME,
			firstMessage: "",
			messageCount: 0,
			modified: 0,
			pinned: false,
			persisted: Boolean(w.sessionFile),
			resident: false,
			activity: {
				...(w.isStreaming ? { streaming: true } : {}),
				...(w.hasQuestion ? { question: w.questionTitle ?? "" } : {}),
				...(w.owner ? { elsewhere: w.owner } : {}),
				...(w.ownerOffline ? { elsewhereOffline: true } : {}),
			},
			...(w.sessionFile ? { address: w.sessionFile } : {}),
			...(w.channel ? { badges: { channel: w.channel } } : {}),
		};
		synthetic.push(row);
		rowByElsewhere.set(w, row);
		if (w.isSubagent && w.parentId) childParentRef.set(row, { owner: w.owner, parentId: w.parentId });
	}

	// w.parentId 是持有方局部 convId（c-N），而 lineage.parent.id 必须是父行 key.id：跨端行 handleId 用稳定 id 后两者不再相等。
	const scopedConvKey = new Map<string, string>();
	const globalKey = new Map<string, string>();
	for (const [w, row] of rowByElsewhere) {
		if (w.convId && w.owner) scopedConvKey.set(`${w.owner}\0${w.convId}`, row.key.id);
		for (const alias of [row.key.id, row.handleId, row.address, w.sessionId, w.sessionFile]) {
			if (alias && !globalKey.has(alias)) globalKey.set(alias, row.key.id);
		}
	}
	for (const [row, ref] of childParentRef) {
		const parentKey =
			(ref.owner ? scopedConvKey.get(`${ref.owner}\0${ref.parentId}`) : undefined) ?? globalKey.get(ref.parentId);
		if (parentKey && parentKey !== row.key.id) {
			row.lineage = {
				parent: { engine: row.key.engine, id: parentKey },
				depth: 1 + (rows.find((p) => p.key.id === parentKey)?.lineage?.depth ?? 0),
				childCount: 0,
			};
		}
	}

	if (synthetic.length === 0) return rows;
	const presentKeys = new Set<string>(rows.map((r) => r.key.id));
	for (const r of synthetic) presentKeys.add(r.key.id);
	const kept = synthetic.filter((r) => !r.lineage?.parent || presentKeys.has(r.lineage.parent.id));
	const childCounts = new Map<string, number>();
	for (const r of kept) {
		const pid = r.lineage?.parent?.id;
		if (pid) childCounts.set(pid, (childCounts.get(pid) ?? 0) + 1);
	}
	for (const r of [...rows, ...kept]) {
		const extra = childCounts.get(r.key.id) ?? 0;
		if (extra > (r.lineage?.childCount ?? 0)) {
			r.lineage = { ...(r.lineage ?? { depth: 0 }), childCount: extra };
		}
	}
	return [...rows, ...kept];
}

/** 出一帧 `session_rows`。 */
export function emitSessionFrame(host: { send(message: ServerMessage): void }, input: SessionFrameInput): SessionRow[] {
	const rows = buildSessionRows(input);
	host.send({
		type: "session_rows",
		project: input.project,
		rows,
		...(input.hasMore ? { hasMore: true } : {}),
		...(input.elsewhere !== undefined ? { elsewhere: [...input.elsewhere] } : {}),
		...(input.activeId !== undefined ? { activeId: input.activeId } : {}),
	});
	return rows;
}

/**
 * 会话行出帧（`SessionFrame`）：把 (目录条目 × 驻留 × 血缘 × 运行态) 合成 `SessionRow[]`，一帧发出。
 *
 * 设计稿 §2.4：这是**唯一**出帧点。P0 阶段以**影子帧**（`session_rows` + `shadow: true`）与旧的
 * `conversations` + `sessions` 并行发出，前端不消费，只用于新旧投影比对（`session-frame-shadow.test.ts`）。
 */
import type { ElsewhereRunning, ServerMessage } from "../shared/protocol.js";
import type { SessionActivity, SessionKey, SessionLineage, SessionRow } from "../shared/session.js";
import type { LineageIndex } from "./lineage.js";
import type { ResidencyRegistry } from "./residency.js";
import type { SessionIndex, SessionRecord } from "./session-index.js";

export interface SessionFrameInput {
	project: string;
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
	return limited.map((record) => {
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
			resident: input.residency.has(record.key),
			activity,
			...(lineage ? { lineage } : {}),
			...(badges ? { badges } : {}),
		};
	});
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

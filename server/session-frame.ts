/**
 * 会话行出帧（`SessionFrame`）：把 (目录条目 × 驻留 × 血缘 × 运行态) 合成 `SessionRow[]`，一帧发出。
 *
 * 设计稿 §2.4：这是**唯一**出帧点。P0 阶段以**影子帧**（`session_rows` + `shadow: true`）与旧的
 * `conversations` + `sessions` 并行发出，前端不消费，只用于新旧投影比对（`session-frame-shadow.test.ts`）。
 */
import type { ServerMessage } from "../shared/protocol.js";
import type { SessionActivity, SessionKey, SessionLineage, SessionRow } from "../shared/session.js";
import type { LineageIndex } from "./lineage.js";
import type { ResidencyRegistry } from "./residency.js";
import type { SessionIndex, SessionRecord } from "./session-index.js";

export interface SessionFrameInput {
	project: string;
	index: SessionIndex;
	residency: ResidencyRegistry;
	/** 血缘边表；缺省 = 没有父子关系。 */
	lineage?: LineageIndex;
	/** 运行态叠加（引擎提供）；缺省 = 空闲。 */
	activity?: (key: SessionKey) => SessionActivity | undefined;
	/** 显示名解析（与既有 `resolveUniversalSessionDisplayName` 同口径）；缺省回落 `title`。 */
	displayName?: (record: SessionRecord) => string | undefined;
}

const DEFAULT_DISPLAY_NAME = "新对话";

function lineageOf(input: SessionFrameInput, key: SessionKey): SessionLineage | undefined {
	const index = input.lineage;
	if (!index) return undefined;
	const parent = index.parentOf(key);
	const childCount = index.childCount(key);
	if (!parent && childCount === 0) return undefined;
	return {
		...(parent ? { parent } : {}),
		depth: index.depthOf(key),
		childCount,
	};
}

export function buildSessionRows(input: SessionFrameInput): SessionRow[] {
	return input.index.list(input.project).map((record) => {
		const activity = input.activity?.(record.key) ?? {};
		const lineage = lineageOf(input, record.key);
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
			persisted: record.persisted,
			resident: input.residency.has(record.key),
			activity,
			...(lineage ? { lineage } : {}),
			...(badges ? { badges } : {}),
		};
	});
}

/** 影子帧开关（P0/P1a，默认关）：`KEEL_SESSION_ROWS_SHADOW=1`。
 *  两个引擎的影子投影（`server/universal/session-rows-shadow.ts`、`server/core/runtime/app/session-rows-shadow.ts`）共读这一处。 */
export function shadowSessionRowsEnabled(): boolean {
	return process.env.KEEL_SESSION_ROWS_SHADOW === "1";
}

/** 出一帧。`shadow: true` = 影子帧（前端不消费，只作新旧投影比对）。 */
export function emitSessionFrame(
	host: { send(message: ServerMessage): void },
	input: SessionFrameInput,
	options: { shadow?: boolean } = {},
): SessionRow[] {
	const rows = buildSessionRows(input);
	host.send({
		type: "session_rows",
		project: input.project,
		rows,
		...(options.shadow ? { shadow: true } : {}),
	});
	return rows;
}

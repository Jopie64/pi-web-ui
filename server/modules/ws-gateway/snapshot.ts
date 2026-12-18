/**
 * 出帧辅助：共享序列化缓存、快照响应与背压阈值。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。纯函数 + 模块级常量，无外部依赖。
 */
import type { ServerMessage } from "../../../shared/protocol.js";
import type { DispatchSession } from "../../core/runtime/engine-service.js";

/** 快照背压：按上一帧大小动态放宽，至少 MIN，最多 FACTOR 倍。 */
export const SNAPSHOT_BACKPRESSURE_FACTOR = 3;
export const SNAPSHOT_BACKPRESSURE_MIN_BYTES = 262_144;
/** 快照被背压挡掉后的重试间隔。 */
export const SNAPSHOT_RETRY_MS = 250;
/** 工具增量单帧上限：超过就跳过这一帧（下一帧快照会补齐）。 */
export const TOOL_DELTA_BACKPRESSURE_BYTES = 1_048_576;
/** attach 超过这个时长还没完成就给客户端提示。 */
export const ATTACH_SLOW_NOTICE_MS = 8_000;

const serializedCache = new WeakMap<ServerMessage, string>();

export function serializeShared(msg: ServerMessage): string {
	const hit = serializedCache.get(msg);
	if (hit !== undefined) return hit;
	const text = JSON.stringify(msg);
	serializedCache.set(msg, text);
	return text;
}

export function respondState(
	cs: DispatchSession,
	send: (msg: ServerMessage) => void | boolean,
	options: { since?: number; force?: boolean } = {},
): void {
	if (cs.respondWithSnapshot) cs.respondWithSnapshot(send, options);
	else cs.flushSnapshot(true);
}

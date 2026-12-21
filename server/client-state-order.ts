import type { ConversationOrderState } from "./core/runtime/projects-schema.js";

/** 从持久化存储中解析并清洗 `conversationOrder`（过滤占位 `conversation:` 键与非法数值）。 */
export function parseConversationOrderState(
	raw: Partial<ConversationOrderState> | null | undefined,
): ConversationOrderState {
	if (!raw) return { version: 0, entries: [] };
	const rawVersion = raw.version;
	const version =
		typeof rawVersion === "number" && Number.isFinite(rawVersion) && rawVersion > 0 ? Math.floor(rawVersion) : 0;
	const entries: [string, number][] = [];
	if (Array.isArray(raw.entries)) {
		for (const pair of raw.entries) {
			if (!Array.isArray(pair) || pair.length < 2) continue;
			const [key, val] = pair;
			if (typeof key !== "string" || !key || key.includes("]:conversation:")) continue;
			if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) continue;
			entries.push([key, val]);
		}
	}
	return { version, entries };
}

/** 合并客户端上报的排序账本并按最近 512 条截断，返回合并结果与是否发生变更。 */
export function mergeConversationOrderState(
	current: ConversationOrderState,
	patch: Partial<ConversationOrderState> | null | undefined,
): { next: ConversationOrderState; changed: boolean } {
	const merged = new Map<string, number>(current.entries);
	let version = current.version;
	let changed = false;

	const patchVersion = patch?.version;
	if (typeof patchVersion === "number" && Number.isFinite(patchVersion) && patchVersion > version) {
		version = Math.floor(patchVersion);
		changed = true;
	}
	if (Array.isArray(patch?.entries)) {
		for (const pair of patch.entries) {
			if (!Array.isArray(pair) || pair.length < 2) continue;
			const [key, val] = pair;
			if (typeof key !== "string" || !key || key.includes("]:conversation:")) continue;
			if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) continue;
			const prev = merged.get(key) ?? 0;
			if (val > prev) {
				merged.set(key, val);
				changed = true;
			}
			if (val > version) {
				version = Math.floor(val);
				changed = true;
			}
		}
	}

	const entries = [...merged.entries()].sort((a, b) => a[1] - b[1]).slice(-512);
	return { next: { version, entries }, changed };
}

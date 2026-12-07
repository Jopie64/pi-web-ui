import { requestJson } from "./api-client";

const LEGACY_STORAGE_KEY = "pi-web-model-usage";

let cachedUsage: Record<string, number> = {};
let legacyMigrated = false;

export function normalizeUsage(raw: unknown): Record<string, number> {
	if (!raw || typeof raw !== "object") return {};
	const out: Record<string, number> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		const n = typeof v === "number" ? Math.floor(v) : 0;
		if (Number.isFinite(n) && n > 0) out[k] = n;
	}
	return out;
}

export function incrementUsage(usage: Record<string, number>, modelId: string): Record<string, number> {
	if (!modelId) return usage;
	return { ...usage, [modelId]: (usage[modelId] ?? 0) + 1 };
}

export function sortByUsage<T extends { id: string }>(models: T[], usage: Record<string, number>): T[] {
	const n = usage;
	return models
		.map((m, i) => ({ m, i, count: n[m.id] ?? 0 }))
		.sort((a, b) => b.count - a.count || a.i - b.i)
		.map((x) => x.m);
}

function readLegacyLocalUsage(): Record<string, number> {
	try {
		if (typeof localStorage === "undefined") return {};
		const raw = localStorage.getItem(LEGACY_STORAGE_KEY);
		return raw ? normalizeUsage(JSON.parse(raw)) : {};
	} catch {
		return {};
	}
}

function clearLegacyLocalUsage(): void {
	try {
		if (typeof localStorage !== "undefined") localStorage.removeItem(LEGACY_STORAGE_KEY);
	} catch {}
}

/** 同步读取当前内存缓存（首次未拉取时用本地遗留数据兜底，避免打开列表瞬间闪烁）。 */
export function loadModelUsage(): Record<string, number> {
	if (Object.keys(cachedUsage).length > 0) return cachedUsage;
	return readLegacyLocalUsage();
}

/** 从服务端数据目录拉取最新计数；若存在旧版 localStorage 计数则自动合并迁移一次。 */
export async function fetchModelUsage(): Promise<Record<string, number>> {
	try {
		const legacy = legacyMigrated ? {} : readLegacyLocalUsage();
		if (Object.keys(legacy).length > 0) {
			const res = await requestJson<{ counts?: unknown }>("/api/model-usage/merge", {
				body: { counts: legacy },
			});
			cachedUsage = normalizeUsage(res.counts);
			legacyMigrated = true;
			clearLegacyLocalUsage();
			return cachedUsage;
		}
		legacyMigrated = true;
		const res = await requestJson<{ counts?: unknown }>("/api/model-usage");
		cachedUsage = normalizeUsage(res.counts);
		return cachedUsage;
	} catch {
		return loadModelUsage();
	}
}

/** 记录一次模型使用：立即更新内存缓存，并异步持久化到服务端数据目录。 */
export function recordModelUsage(modelId: string): Record<string, number> {
	if (!modelId) return cachedUsage;
	cachedUsage = incrementUsage(loadModelUsage(), modelId);
	void requestJson<{ counts?: unknown }>("/api/model-usage/increment", {
		body: { modelId },
	})
		.then((res) => {
			if (res && typeof res === "object" && res.counts !== undefined) {
				cachedUsage = normalizeUsage(res.counts);
			}
		})
		.catch(() => {});
	return cachedUsage;
}

/** 仅供测试重置模块级缓存。 */
export function resetModelUsageCacheForTests(): void {
	cachedUsage = {};
	legacyMigrated = false;
}

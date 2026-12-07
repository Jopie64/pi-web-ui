import { join } from "node:path";
import { openVersionedDoc } from "./versioned-doc.js";

/**
 * 模型使用次数存储：版本化单文档 `model-usage.json`。
 *
 * 为什么放在数据目录而不是浏览器的 localStorage：
 * 模型使用频率属于用户在这台机器/工作环境上的长期偏好，不应该清缓存或换端口/浏览器就清零。
 *
 * 判据与写盘全交给 `openVersionedDoc`（认不出就拒写，绝不把空库写回去）。
 */
export const MODEL_USAGE_DOC_VERSION = 1;
export const MAX_MODEL_USAGE_ENTRIES = 500;
const MODEL_ID_MAX = 256;

interface ModelUsageDocument {
	counts: Record<string, number>;
}

export const modelUsageDocPath = (dataDir: string): string => join(dataDir, "model-usage.json");

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function cleanModelId(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > MODEL_ID_MAX) return null;
	// eslint-disable-next-line no-control-regex
	if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
	return trimmed;
}

export function normalizeModelUsageCounts(raw: unknown): Record<string, number> {
	if (!isRecord(raw)) return {};
	const entries: Array<[string, number]> = [];
	for (const [key, value] of Object.entries(raw)) {
		const id = cleanModelId(key);
		if (!id) continue;
		const n = typeof value === "number" ? Math.floor(value) : 0;
		if (Number.isFinite(n) && n > 0) entries.push([id, n]);
	}
	if (entries.length > MAX_MODEL_USAGE_ENTRIES) {
		entries.sort((a, b) => b[1] - a[1]);
		entries.length = MAX_MODEL_USAGE_ENTRIES;
	}
	return Object.fromEntries(entries);
}

function openStore(dataDir: string) {
	return openVersionedDoc<ModelUsageDocument>({
		file: modelUsageDocPath(dataDir),
		label: "model-usage",
		versions: [MODEL_USAGE_DOC_VERSION],
		parse: (value) => {
			if (!isRecord(value) || !isRecord(value.counts)) return null;
			return { counts: normalizeModelUsageCounts(value.counts) };
		},
		serialize: (value) => ({ version: MODEL_USAGE_DOC_VERSION, counts: value.counts }),
		empty: () => ({ counts: {} }),
	});
}

// 按 dataDir 串行化写入，避免连续发消息时读-改-写交错覆盖。
const writeQueues = new Map<string, Promise<unknown>>();

function serializeWrite<T>(key: string, task: () => Promise<T>): Promise<T> {
	const prev = writeQueues.get(key) ?? Promise.resolve();
	const next = prev.then(task, task);
	const settled = next.then(
		() => undefined,
		() => undefined,
	);
	writeQueues.set(key, settled);
	settled.finally(() => {
		if (writeQueues.get(key) === settled) writeQueues.delete(key);
	});
	return next;
}

export interface ModelUsageStore {
	getUsage(): Record<string, number>;
	increment(modelId: string): Promise<Record<string, number>>;
	merge(counts: Record<string, number>): Promise<Record<string, number>>;
}

export function modelUsageStore(dataDir: string): ModelUsageStore {
	return {
		getUsage: () => openStore(dataDir).read().counts,
		increment(modelId: string) {
			const id = cleanModelId(modelId);
			if (!id) return Promise.resolve(openStore(dataDir).read().counts);
			return serializeWrite(dataDir, async () => {
				const doc = openStore(dataDir);
				const current = doc.assertWritable().counts;
				const next = normalizeModelUsageCounts({
					...current,
					[id]: (current[id] ?? 0) + 1,
				});
				await doc.write({ counts: next });
				return next;
			});
		},
		merge(incoming: Record<string, number>) {
			const cleaned = normalizeModelUsageCounts(incoming);
			if (Object.keys(cleaned).length === 0) return Promise.resolve(openStore(dataDir).read().counts);
			return serializeWrite(dataDir, async () => {
				const doc = openStore(dataDir);
				const current = doc.assertWritable().counts;
				const merged: Record<string, number> = { ...current };
				for (const [id, count] of Object.entries(cleaned)) {
					// 合并历史数据时取较大值，避免同一台机器多标签页重复迁移把次数翻倍。
					merged[id] = Math.max(merged[id] ?? 0, count);
				}
				const next = normalizeModelUsageCounts(merged);
				await doc.write({ counts: next });
				return next;
			});
		},
	};
}

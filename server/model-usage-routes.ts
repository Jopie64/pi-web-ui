import type { Express } from "express";
import { StorageBlockedError } from "./versioned-doc.js";
import { modelUsageStore, normalizeModelUsageCounts } from "./model-usage-store.js";

/**
 * 模型使用次数的 HTTP 端点（读取 / 累加 / 合并迁移）。
 *
 * 走 HTTP 而不是 WS（与 custom-cli-routes 同口径）：不参与会话快照，减少协议与出帧闸耦合。
 */
export function registerModelUsageRoutes(app: Express, opts: { dataDir: string }): void {
	const store = () => modelUsageStore(opts.dataDir);

	app.get("/api/model-usage", (_req, res) => {
		try {
			res.json({ counts: store().getUsage() });
		} catch (error) {
			res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});

	app.post("/api/model-usage/increment", async (req, res) => {
		const body = (req.body ?? {}) as { modelId?: unknown };
		if (typeof body.modelId !== "string" || !body.modelId.trim()) {
			res.status(400).json({ error: "modelId required" });
			return;
		}
		try {
			const counts = await store().increment(body.modelId);
			res.json({ counts });
		} catch (error) {
			if (error instanceof StorageBlockedError) {
				res.status(409).json({ error: error.message });
				return;
			}
			res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});

	app.post("/api/model-usage/merge", async (req, res) => {
		const body = (req.body ?? {}) as { counts?: unknown };
		const counts = normalizeModelUsageCounts(body.counts);
		try {
			const next = await store().merge(counts);
			res.json({ counts: next });
		} catch (error) {
			if (error instanceof StorageBlockedError) {
				res.status(409).json({ error: error.message });
				return;
			}
			res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});
}

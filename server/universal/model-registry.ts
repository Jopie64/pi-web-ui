/**
 * 模型目录与上下文窗口：
 * - 引擎列出的模型（内置种子 + 运行时发现）只存一份，按「provider/id」与裸 id 双键索引；
 * - 上下文窗口只有一个读取口径：`resolveContextMeta()`（本地 override → 目录发现 → 引擎运行时自报）。
 *
 * 从 universal-session.ts 的巨型类里抽出（同一个文件目录下的协作对象）。
 */
import { readModelsJson } from "../model-resolver.js";
import type { ContextWindowSource } from "../core/runtime/context-usage-percent.js";

export interface UniversalModelEntry {
	id: string;
	name: string;
	provider: string;
	vision: boolean;
	contextWindow?: number;
	contextWindowSource?: ContextWindowSource;
}

export class ModelRegistry {
	private readonly models = new Map<string, UniversalModelEntry>();
	/**
	 * 引擎运行时自报的上下文窗口（ACP `usage_update.size`、codex `modelContextWindow`）。
	 * 出帧时窗口只有一个来源 `resolveContextMeta()`，记在这里它才读得到；
	 * 否则手里握着真窗口也会被覆盖成 0，底栏只能显示「用量 / 未知」。
	 */
	private readonly runtimeContextWindows = new Map<string, number>();

	get modelsMap(): Map<string, UniversalModelEntry> {
		return this.models;
	}

	seedBuiltin(driverId: string, models: ReadonlyArray<{ id: string; name: string }>): void {
		for (const d of models) {
			const canonicalId = `${driverId}/${d.id}`;
			const entry = { id: d.id, name: d.name, provider: driverId, vision: true };
			this.models.set(canonicalId, entry);
			this.models.set(d.id, entry);
		}
	}

	resolveInfo(currentModel: string, driverId: string): { id: string; name: string; provider: string; vision: boolean } {
		const found = this.models.get(currentModel);
		if (found) return found;

		if (currentModel.includes("/")) {
			const slash = currentModel.indexOf("/");
			const provider = currentModel.slice(0, slash);
			const bareId = currentModel.slice(slash + 1);
			return {
				id: bareId,
				name: bareId,
				provider,
				vision: true,
			};
		}

		return {
			id: currentModel,
			name: currentModel,
			provider: driverId,
			vision: true,
		};
	}

	resolveContextMeta(
		currentModel: string,
		agentDir: string,
	): {
		contextWindow: number;
		source: ContextWindowSource;
	} {
		const { providers } = readModelsJson(agentDir);
		for (const p of Object.values(providers)) {
			if (Array.isArray(p.models)) {
				for (const m of p.models) {
					const row = m as Record<string, unknown>;
					if (typeof row.id === "string" && (row.id === currentModel || currentModel.endsWith(`/${row.id}`))) {
						if (typeof row.contextWindow === "number" && row.contextWindow > 0) {
							return { contextWindow: row.contextWindow, source: "override" };
						}
					}
				}
			}
		}
		const mapped = this.models.get(currentModel);
		if (mapped && typeof mapped.contextWindow === "number" && mapped.contextWindow > 0) {
			return {
				contextWindow: mapped.contextWindow,
				source: mapped.contextWindowSource ?? "discovered",
			};
		}
		const runtime = this.runtimeContextWindows.get(currentModel);
		if (typeof runtime === "number" && runtime > 0) {
			return { contextWindow: runtime, source: "discovered" };
		}
		return { contextWindow: 0, source: "unknown" };
	}

	/** 记下引擎报的真实窗口（只认引擎给的，不用本地推导值回填，免得自证循环）。 */
	noteRuntimeContextWindow(currentModel: string, contextWindow: number | undefined): void {
		if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) return;
		if (this.runtimeContextWindows.get(currentModel) === contextWindow) return;
		this.runtimeContextWindows.set(currentModel, contextWindow);
	}

	resolveContextWindow(currentModel: string, agentDir: string): number {
		return this.resolveContextMeta(currentModel, agentDir).contextWindow;
	}
}

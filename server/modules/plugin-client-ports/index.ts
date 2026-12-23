/**
 * 插件客户端能力端口：把引擎的 pluginClient 适配到 PluginManager 的
 * conversationLister / Searcher / Writer / modelLister / runSteerer / runAborter / llmProvider。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。引擎实例在组合根里是 `let`，用 getter 注入。
 */
import type { EngineService } from "../../engine-service.js";
import type { PluginManager } from "../../plugins.js";
import type { EngineId } from "../../../shared/protocol.js";
import type { AcpEnginePool } from "../engine-pool/index.js";
import { pickLatestClientSnapshot } from "../../plugin-conversation-view.js";
import type { ClientStateStore } from "../../client-state.js";
import type { SkillCatalogEntry } from "../../skill-tool.js";
import { evaluateDecision, evaluateDecisionBatch } from "../../decision-service.js";
import { ALL_AGENT_TOOL_ENTRIES, isToolSupportedOnPlatform } from "../../../shared/tool-catalog.js";

export interface PluginClientPortsDeps {
	pluginMgr: PluginManager;
	getPiServiceInstance: () => EngineService | null;
	activeEngines: () => EngineService[];
	ensureEngine: (engine: EngineId) => EngineService;
	acpEnginePool: AcpEnginePool;
	resolveClientEngine: (clientId: string) => EngineId;
	getService: () => EngineService;
	deviceCenter: { workItems(method: string, args: Record<string, unknown>): Promise<unknown> };
	stateStore: Pick<ClientStateStore, "getPresets" | "getSettings">;
	skillCatalogFor: (clientId: string, cwd: string) => SkillCatalogEntry[];
}

export function mountPluginClientPorts(deps: PluginClientPortsDeps): void {
	const {
		pluginMgr,
		getPiServiceInstance,
		activeEngines,
		ensureEngine,
		acpEnginePool,
		resolveClientEngine,
		getService,
		deviceCenter,
		stateStore,
		skillCatalogFor,
	} = deps;
	const pm = pluginMgr as unknown as Record<string, unknown>;
	type PluginConvListItem = { id: string; title: string; cwd: string; kind: string; isStreaming: boolean };
	type PluginListerClient = {
		listRunningForPlugins?: () => PluginConvListItem[];
		listHistoryForPlugins?: (limit?: number) => Promise<PluginConvListItem[]>;
	};
	type PluginSearchClient = {
		searchForPlugins?: (q: string, n?: number) => Promise<{ id: string; title: string }[]>;
	};
	type PluginWriteClient = {
		writeForPlugins?: (cid: string, t: string) => Promise<{ ok: boolean; error?: string }>;
	};
	type PluginModelsClient = {
		listModelsForPlugins?: () => Promise<{ id: string; provider: string; vision: boolean }[]>;
	};
	type PluginAbortClient = {
		abortForPlugins?: (cid: string) => Promise<{ ok: boolean; error?: string }>;
	};
	type PluginSteerClient = {
		steerForPlugins?: (cid: string, t: string) => Promise<{ ok: boolean; error?: string }>;
	};
	const pickClient = (): ReturnType<NonNullable<EngineService["pluginClient"]>> => {
		try {
			return getPiServiceInstance()?.pluginClient?.();
		} catch {
			return undefined;
		}
	};
	(pm as any).conversationLister = async () => {
		try {
			const cs = pickClient() as PluginListerClient | undefined;
			if (!cs) return [];
			const running = typeof cs.listRunningForPlugins === "function" ? cs.listRunningForPlugins() : [];
			const history = typeof cs.listHistoryForPlugins === "function" ? await cs.listHistoryForPlugins(50) : [];
			return [...running, ...history];
		} catch {
			return [];
		}
	};
	(pm as any).conversationSearcher = async (query: string, limit?: number) => {
		try {
			const cs = pickClient() as PluginSearchClient | undefined;
			if (!cs || typeof cs.searchForPlugins !== "function") return [];
			return await cs.searchForPlugins(query, limit ?? 20);
		} catch {
			return [];
		}
	};
	(pm as any).conversationWriter = async (id: string, text: string) => {
		try {
			const cs = pickClient() as PluginWriteClient | undefined;
			if (!cs || typeof cs.writeForPlugins !== "function")
				return { ok: false, error: "当前引擎不支持对话投递（仅标准 pi 引擎）" };
			return await cs.writeForPlugins(id, text);
		} catch (err) {
			return { ok: false, error: (err as Error).message };
		}
	};
	(pm as any).modelLister = async () => {
		try {
			const cs = pickClient() as PluginModelsClient | undefined;
			if (!cs || typeof cs.listModelsForPlugins !== "function") return [];
			return await cs.listModelsForPlugins();
		} catch {
			return [];
		}
	};
	(pm as any).runSteerer = async (id: string, text: string) => {
		try {
			const cs = pickClient() as PluginSteerClient | undefined;
			if (!cs || typeof cs.steerForPlugins !== "function") return { ok: false, error: "not supported" };
			return await cs.steerForPlugins(id, text);
		} catch (err) {
			return { ok: false, error: (err as Error).message };
		}
	};
	(pm as any).runAborter = async (id: string) => {
		try {
			if (id.startsWith("pr-")) {
				const pi = getPiServiceInstance();
				if (!pi?.abortPluginRun) return { ok: false, error: "not supported" };
				return await pi.abortPluginRun(id);
			}
			const cs = pickClient() as PluginAbortClient | undefined;
			if (!cs || typeof cs.abortForPlugins !== "function") return { ok: false, error: "not supported" };
			return await cs.abortForPlugins(id);
		} catch (err) {
			return { ok: false, error: (err as Error).message };
		}
	};
	(pm as any).llmProvider = async (pluginId: string, req: unknown) => {
		try {
			for (const s of activeEngines()) {
				if (s && typeof (s as any).completeForPlugins === "function") {
					return await (s as any).completeForPlugins(pluginId, (req ?? {}) as { prompt?: string });
				}
			}
			const svc = ensureEngine("pi") as unknown as {
				completeForPlugins?: (
					pluginId: string,
					req: { prompt?: string; system?: string; model?: string; maxChars?: number; timeoutMs?: number },
				) => Promise<{ ok: boolean; text?: string; model?: string; error?: string }>;
			};
			if (typeof svc.completeForPlugins !== "function") return { ok: false, error: "当前引擎不支持 LLM 直调" };
			return await svc.completeForPlugins(pluginId, (req ?? {}) as { prompt?: string });
		} catch (err) {
			return { ok: false, error: (err as Error).message };
		}
	};

	const decisionEnvFor = (pluginId: string) => ({
		settings: () => {
			const s = stateStore.getSettings?.("default") ?? {};
			return {
				decisionProvider: s.decisionProvider,
				decisionModel: s.decisionModel,
				decisionEndpoint: s.decisionEndpoint,
				decisionApiKey: s.decisionApiKey,
			};
		},
		completeLlm: (req: { prompt: string; system?: string; model?: string; maxChars?: number; timeoutMs?: number }) =>
			(
				pm.llmProvider as (
					id: string,
					r: unknown,
				) => Promise<{ ok: boolean; text?: string; model?: string; error?: string }>
			)(pluginId, req),
	});
	(pm as any).decisionProvider = {
		evaluate: (pluginId: string, req: Parameters<typeof evaluateDecision>[0]) =>
			evaluateDecision(req, decisionEnvFor(pluginId)),
		evaluateBatch: (
			pluginId: string,
			items: Parameters<typeof evaluateDecisionBatch>[0],
			opts?: { concurrency?: number },
		) => evaluateDecisionBatch(items, decisionEnvFor(pluginId), opts),
	};

	pluginMgr.conversationProvider = (opts) => {
		const targetId = opts?.clientId?.trim();
		if (targetId) {
			try {
				return ensureEngine(resolveClientEngine(targetId)).readConversationForPlugins?.(opts) ?? null;
			} catch {
				return null;
			}
		}
		const entries: Array<[EngineId, EngineService]> = [
			...(getPiServiceInstance() ? ([["pi", getPiServiceInstance()]] as Array<[EngineId, EngineService]>) : []),
			...acpEnginePool.entries(),
		];
		const snapshots = entries.map(([id, svc]) => {
			try {
				const snap = svc.readConversationForPlugins?.() ?? null;
				return snap && resolveClientEngine(snap.clientId) === id ? snap : null;
			} catch {
				return null;
			}
		});
		return pickLatestClientSnapshot(snapshots);
	};
	pluginMgr.workItemsProvider = (pluginId, method, args) =>
		deviceCenter.workItems(method, { ...args, connectorId: pluginId });
	pluginMgr.chatProvider = (pluginId, req) =>
		getService().chatFromPlugin?.(pluginId, req) ??
		Promise.reject(new Error("当前引擎不支持无头调用（仅标准 pi 引擎）"));
	pluginMgr.newChatProvider = (pluginId, req) =>
		getService().newChatFromPlugin?.(pluginId, req) ??
		Promise.reject(new Error("当前引擎不支持新建对话（仅标准 pi 引擎）"));
	pluginMgr.provideService("host", "agentOptions", ({ cwd }: { cwd?: string } = {}) => {
		const dir = String(cwd ?? "").trim();
		let promptPresets: Array<{ name: string }> = [];
		try {
			promptPresets = stateStore.getPresets("").map((preset) => ({ name: preset.name }));
		} catch {}
		const tools = ALL_AGENT_TOOL_ENTRIES.filter((tool) => isToolSupportedOnPlatform(tool.name)).map((tool) => ({
			name: tool.name,
			group: tool.group,
			defaultOn: tool.defaultOn,
		}));
		let skills: Array<{ name: string; description?: string }> = [];
		if (dir) {
			try {
				skills = skillCatalogFor("", dir).map((skill) => ({
					name: skill.name,
					...(skill.description ? { description: skill.description } : {}),
				}));
			} catch {}
		}
		return { promptPresets, tools, skills };
	});
	pluginMgr.onAgentToolsChanged = () => {
		getService().applyPluginAgentTools();
		void pluginMgr.pushToAll().catch(() => {});
	};
	pluginMgr.onCommandsChanged = () => getService().applyPluginCommandCatalog();
	pluginMgr.onMarkersChanged = () => getService().applyPluginMarkers?.();
	pluginMgr.onBgTasksChanged = () => getService().refreshBackgroundServers();
}

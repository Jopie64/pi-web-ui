/**
 * 运行时访问器：引擎清单及其派生视图（活跃引擎、并行项目同伴、每客户端 UI 上下文、技能目录）。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。引擎清单只在这里派生一份，
 * 跨客户端路由与工具目录都从它读取，避免另写第二张表。
 */
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { EngineId, ServerMessage } from "../../../shared/protocol.js";
import type { ClientStateStore } from "../../client-state.js";
import type { EngineHolder } from "../../engine-owner-route.js";
import type { EngineService } from "../../engine-service.js";
import { discoverDiskSkills } from "../../skill-discovery.js";
import type { SkillCatalogEntry } from "../../skill-tool.js";
import { WebUIContext } from "../../webui-context.js";
import type { AcpEnginePool } from "../engine-pool/index.js";

export interface RuntimeAccessorsDeps {
	acpPool: AcpEnginePool;
	getPiServiceInstance: () => EngineService | null;
	sharedStateStore: ClientStateStore;
}

export function createRuntimeAccessors(deps: RuntimeAccessorsDeps): {
	coreWebUis: Map<string, WebUIContext>;
	coreWebUiOf: (
		clientId: string,
		send?: (msg: ServerMessage) => void,
		context?: { activeConversationId: () => string | null },
	) => WebUIContext;
	engineHolders: () => EngineHolder[];
	activeEngines: () => EngineService[];
	allParallelProjectPeers: (
		cwd: string,
		excludeConvId?: string,
		excludeClientId?: string,
		skipService?: EngineService | null,
	) => Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }>;
	skillCatalogFor: (clientId: string, cwd: string) => SkillCatalogEntry[];
} {
	const { acpPool, getPiServiceInstance, sharedStateStore } = deps;

	/**
	 * core 模式的每客户端 UI 上下文：`WebUIContext` 用的就是内核那两张表（`dialogs` / `overlays`），
	 * 扩展开出来的 dialog 因此与内核 handler 打在同一份表上。断开时连同 UI 桥一起丢引用（重连是新的帧出口）。
	 */
	const coreWebUis = new Map<string, WebUIContext>();
	function coreWebUiOf(
		clientId: string,
		send?: (msg: ServerMessage) => void,
		context?: { activeConversationId: () => string | null },
	): WebUIContext {
		const existing = coreWebUis.get(clientId);
		if (existing) return existing;
		const created = new WebUIContext((msg) => send?.(msg), {
			activeConversationId: context?.activeConversationId ?? (() => null),
		});
		coreWebUis.set(clientId, created);
		return created;
	}

	/**
	 * 活着的引擎实例（身份 + 实例成对）：**引擎清单只在这里**，`activeEngines()` 与跨客户端路由
	 * （`server/engine-owner-route.ts`）都从这一份派生 —— 引擎身份不能另写一张表，否则会漂。
	 */
	function engineHolders(): EngineHolder[] {
		const list: EngineHolder[] = [];
		const add = (engine: EngineId, service: EngineService | null): void => {
			if (service) list.push({ engine, service });
		};
		add("pi", getPiServiceInstance());
		for (const [engine, service] of acpPool.entries()) add(engine, service);
		return list;
	}

	function activeEngines(): EngineService[] {
		return engineHolders().map((h) => h.service);
	}

	/** 汇总所有活跃引擎在同一工作目录的并行运行对话（供 UI 并行提醒与 AI 认领简报跨引擎共用）。 */
	function allParallelProjectPeers(
		cwd: string,
		excludeConvId?: string,
		excludeClientId?: string,
		skipService?: EngineService | null,
	): Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }> {
		if (!cwd) return [];
		const out: Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }> = [];
		for (const svc of activeEngines()) {
			if (skipService && svc === skipService) continue;
			const peers = svc.listParallelProjectPeers?.(cwd, excludeConvId, excludeClientId);
			if (peers?.length) out.push(...peers);
		}
		return out;
	}

	/**
	 * 技能目录（单源：磁盘发现 `server/skill-discovery.ts`）减去该客户端设置里禁用的那些。
	 * 只有 `skill` 工具用它；SDK 自己注入的 `<available_skills>` 走 resourceLoader，两处互不覆盖。
	 */
	function skillCatalogFor(clientId: string, cwd: string): SkillCatalogEntry[] {
		const disabled = new Set(sharedStateStore.getSettingsSnapshot(clientId)?.disabledSkills ?? []);
		return discoverDiskSkills({ cwd, agentDir: getAgentDir() })
			.filter((s) => !s.disableModelInvocation && !disabled.has(s.name))
			.map((s) => ({
				name: s.name,
				description: s.description,
				filePath: s.filePath,
				...(s.source ? { source: s.source } : {}),
				...(s.scope ? { scope: s.scope } : {}),
			}));
	}

	return { coreWebUis, coreWebUiOf, engineHolders, activeEngines, allParallelProjectPeers, skillCatalogFor };
}

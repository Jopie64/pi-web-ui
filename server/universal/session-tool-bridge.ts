/**
 * 会话工具桥接与内部 MCP 装配（从 `UniversalSession` 拆出）。
 *
 * 负责发现磁盘技能、组装 `buildKeelHostTools` 宿主工具候选，以及筛选内部 MCP 工具。
 */
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ServerMessage, ToolBridgeEngineId } from "../../shared/protocol.js";
import type { BackgroundTaskService } from "../background-task-service.js";
import { backgroundToolFace } from "../bg-tasks/index.js";
import type { ClaimStore } from "../claim-store.js";
import type { ClientStateStore } from "../client-state.js";
import type { AskUserPort } from "../core/runtime/adapters/tools/ask-question.js";
import type { PageCallRequest, PageCallResult } from "../core/runtime/browser-page-tool.js";
import type { PhoneCallRequest, PhoneCallResult } from "../core/runtime/contracts/phone.js";
import type { ServerLang } from "../i18n.js";
import { getSharedMemoryService } from "../memory/index.js";
import type { SandboxManager } from "../sandbox-service.js";
import type { SchedulerStore } from "../scheduler-tasks.js";
import { discoverDiskSkills } from "../skill-discovery.js";
import type { SkillCatalogEntry } from "../skill-tool.js";
import type { SubagentToolHost } from "../subagents.js";
import type { TerminalManager } from "../terminals.js";
import { bridgeToolContext, buildKeelHostTools } from "../tool-bridge-host.js";
import { collectToolBridgeCandidates, selectToolBridgeCandidates } from "../tool-bridge-inventory.js";
import { resolveToolBridgeConfig } from "../tool-bridge-settings.js";
import { isInternalMcpToolEligible, type InternalMcpToolDef } from "./internal-mcp.js";
import type { UniversalConversation } from "./universal-types.js";

export interface SessionToolBridgeHost {
	readonly clientId: string;
	readonly agentDir: string;
	readonly dataDir: string;
	readonly engine: ToolBridgeEngineId;
	getCwd(): string;
	setCwd(path: string): Promise<void>;
	getLang(): ServerLang;
	getStateStore(): ClientStateStore | undefined;
	getSandboxes(): SandboxManager;
	getTerminals(): TerminalManager;
	getBackgroundTasks(): BackgroundTaskService | undefined;
	getSchedulerStore(): (() => SchedulerStore | undefined) | undefined;
	getClaimStore(): (() => ClaimStore | undefined) | undefined;
	getSubagentHost(): SubagentToolHost;
	getPluginToolsProvider(): ((cwd?: string) => unknown[]) | undefined;
	getConversation(id: string): UniversalConversation | undefined;
	nativeAskUser(): boolean;
	askUserForConversation(conversationId: string): AskUserPort;
	pageCall(req: PageCallRequest, signal: { aborted?: boolean }, conversationId?: string): Promise<PageCallResult>;
	phoneCall(req: PhoneCallRequest, signal: { aborted?: boolean }, conversationId?: string): Promise<PhoneCallResult>;
	refreshWorktreeInfo(): Promise<void>;
	flushSnapshot(): void;
	send?(msg: ServerMessage): void;
}

/** 工具桥接里的 `skill` 目录：磁盘发现的技能减去设置里禁用的那些。 */
export function bridgeSkills(host: SessionToolBridgeHost, cwd: string): SkillCatalogEntry[] {
	const disabled = new Set(host.getStateStore()?.getSettings(host.clientId)?.disabledSkills ?? []);
	return discoverDiskSkills({ cwd, agentDir: host.agentDir })
		.filter((s) => !s.disableModelInvocation && !disabled.has(s.name))
		.map((s) => ({
			name: s.name,
			description: s.description,
			filePath: s.filePath,
			...(s.source ? { source: s.source } : {}),
			...(s.scope ? { scope: s.scope } : {}),
		}));
}

export function toolBridgeCandidates(host: SessionToolBridgeHost, cwd: string, conversationId: string) {
	const schedulerStore = host.getSchedulerStore();
	const claimStore = host.getClaimStore();
	const sandboxes = host.getSandboxes();
	const pluginToolsProvider = host.getPluginToolsProvider();

	const hostTools = buildKeelHostTools({
		cwd,
		ownerId: host.clientId,
		conversationId,
		subagents: host.getSubagentHost(),
		...(host.nativeAskUser() ? {} : { askUser: host.askUserForConversation(conversationId) }),
		getLang: () => host.getLang(),
		pageCall: (req, signal, convId) => host.pageCall(req, signal, convId ?? conversationId),
		terminals: host.getTerminals(),
		background: () => {
			const tasks = host.getBackgroundTasks();
			if (!tasks) return undefined;
			return backgroundToolFace(tasks.registryFor(host.clientId));
		},
		...(schedulerStore ? { schedule: { store: () => schedulerStore(), engine: () => host.engine } } : {}),
		...(claimStore
			? {
					claimFiles: {
						store: () => claimStore(),
						title: (id?: string) => host.getConversation(id ?? "")?.title ?? "",
					},
				}
			: {}),
		...(host.agentDir ? { obsRecall: { sessionsDir: join(host.agentDir, "sessions") } } : {}),
		canvas: { dataDir: host.dataDir },
		...(host.dataDir ? { enginePlugin: { dataDir: () => host.dataDir } } : {}),
		...(host.dataDir ? { memory: { service: getSharedMemoryService(host.dataDir) } } : {}),
		skills: () => bridgeSkills(host, cwd),
		worktree: {
			getCwd: () => host.getCwd(),
			setCwd: (path) => host.setCwd(path),
			onChanged: () => host.refreshWorktreeInfo(),
		},
		sandbox: {
			sandboxes,
			getCwd: () => host.getCwd(),
			setCwd: (path) => host.setCwd(path),
			onSandboxesChanged: async () => {
				host.flushSnapshot();
			},
			getConversationId: () => conversationId,
			resetSandbox: (target) => sandboxes.reset(target),
			destroySandbox: (target) => sandboxes.destroy(target),
			applySandboxToSource: (target, revision) => sandboxes.applyToSource(target, revision),
		},
		phoneCall: (req, signal, convId) => host.phoneCall(req, signal, convId ?? conversationId),
	});
	return collectToolBridgeCandidates(hostTools, [pluginToolsProvider?.(cwd) ?? []]);
}

export function buildInternalMcpTools(host: SessionToolBridgeHost, conversationId: string): InternalMcpToolDef[] {
	const cwd = host.getConversation(conversationId)?.cwd ?? host.getCwd();
	const stateStore = host.getStateStore();
	const config = resolveToolBridgeConfig(stateStore?.getSettingsSnapshot(host.clientId), host.engine);
	const selected = selectToolBridgeCandidates(toolBridgeCandidates(host, cwd, conversationId), config);
	const out: InternalMcpToolDef[] = [];
	for (const candidate of selected) {
		const tool = candidate.raw as ToolDefinition;
		if (!tool || !isInternalMcpToolEligible(tool.name)) continue;
		if (tool.name === "ask_user_question" && host.nativeAskUser()) continue;
		if (
			tool.name === "ask_user_question" &&
			stateStore?.getSettingsSnapshot(host.clientId)?.questionnaireEnabled === false
		)
			continue;
		out.push({
			name: tool.name,
			description: tool.description ?? tool.label ?? tool.name,
			inputSchema: (tool.parameters as Record<string, unknown>) ?? { type: "object", properties: {} },
			execute: async (args, signal) => {
				try {
					const res = (await tool.execute(
						`mcp_${Date.now()}`,
						args as never,
						signal,
						undefined as any,
						bridgeToolContext(cwd),
					)) as { content?: Array<{ type: string; text?: string }> };
					const text = (res.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
					return { output: text };
				} catch (err: unknown) {
					return { error: err instanceof Error ? err.message : String(err) };
				}
			},
		});
	}
	return out;
}

/**
 * 工作区切换、工作树上下文与根目录配置（从 `UniversalSession` 拆出）。
 */
import { type ClientStateStore, normalizePathKey } from "../client-state.js";
import type { WorktreeInfo } from "../../shared/protocol.js";
import { assertEngineWorkspaceSupported } from "../sandbox-engines.js";
import type { SandboxManager } from "../sandbox-service.js";
import { getWorktreeContext, removeWorktree } from "../worktree-service.js";
import type { BaseAgentDriver } from "./driver-base.js";
import type { UniversalSessionStore } from "./session-store.js";
import type { UniversalConversation } from "./universal-types.js";

export interface WorkspaceOpsHost {
	readonly clientId: string;
	readonly engine: string;
	readonly sandboxes: SandboxManager;
	readonly store: UniversalSessionStore;
	readonly stateStore?: ClientStateStore;
	readonly conversations: Map<string, UniversalConversation>;
	readonly conversationDrivers: Map<string, BaseAgentDriver>;
	getCwd(): string;
	setCwdValue(path: string): void;
	getSwitchingProject(): boolean;
	setSwitchingProject(switching: boolean): void;
	bumpProjectGeneration(): void;
	getDriver(): BaseAgentDriver;
	setDriver(driver: BaseAgentDriver): void;
	freshDriver(cwd: string): BaseAgentDriver | null;
	configureDriver(driver: BaseAgentDriver): void;
	stopAllSubagents(): Promise<void>;
	activateConversation(conv: UniversalConversation): void;
	createEmptyConversation(title: string, ephemeral?: boolean): UniversalConversation;
	refreshSessions(): Promise<void>;
	pushProjects(): Promise<void>;
	getModelsListed(): boolean;
	getCurrentModel(): string;
	isModelCompatible(modelId: string): boolean;
	pickCompatibleFallbackModel(): string | undefined;
	setModel(modelId: string): Promise<void>;
	setWorktreeInfo(info: WorktreeInfo | null): void;
	flushSnapshot(): void;
	getLang(): string;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
}

export async function setUniversalCwd(host: WorkspaceOpsHost, path: string): Promise<void> {
	assertEngineWorkspaceSupported(host.sandboxes, path, host.engine);
	if (host.getSwitchingProject()) throw new Error("Workspace switch already in progress");
	host.setSwitchingProject(true);
	try {
		await host.stopAllSubagents();
		const prevCwd = host.getCwd();
		for (const conv of host.conversations.values()) {
			if (!conv.cwd) conv.cwd = prevCwd;
		}
		host.bumpProjectGeneration();
		host.setCwdValue(path);
		const currentDriver = host.getDriver();
		if ([...host.conversationDrivers.values()].includes(currentDriver)) {
			const template = host.freshDriver(path);
			if (template && template !== currentDriver) {
				host.configureDriver(template);
				host.setDriver(template);
			}
		}
		host.getDriver().setCwd(path);

		const existing = host.store.listConversations(path);
		if (existing.length > 0) {
			for (const conv of existing) {
				if (!conv.cwd) conv.cwd = path;
				if (!host.conversations.has(conv.id)) {
					host.conversations.set(conv.id, conv);
				}
			}
			host.activateConversation(host.conversations.get(existing[0].id) ?? existing[0]);
		} else {
			const inMemForCwd = Array.from(host.conversations.values()).filter(
				(c) => normalizePathKey(c.cwd ?? path) === normalizePathKey(path),
			);
			if (inMemForCwd.length > 0) {
				host.activateConversation(inMemForCwd[0]);
			} else {
				host.activateConversation(host.createEmptyConversation("新对话"));
			}
		}

		await host.refreshSessions();
		await refreshUniversalWorktreeInfo(host);
		if (typeof host.stateStore?.remember === "function") {
			host.stateStore.remember(host.clientId, path, { promote: false });
		}
		void host.pushProjects();
		const savedModel =
			host.stateStore?.getProjectModel(host.clientId, path, host.engine) ??
			host.stateStore?.getDefaultModel(host.engine);
		const modelsListed = host.getModelsListed();
		const currentModel = host.getCurrentModel();
		const targetModel =
			savedModel && (!modelsListed || host.isModelCompatible(savedModel))
				? savedModel
				: modelsListed && !host.isModelCompatible(currentModel)
					? host.pickCompatibleFallbackModel()
					: undefined;
		if (targetModel && targetModel !== currentModel) {
			void host.setModel(targetModel).catch(() => {});
		}
		host.flushSnapshot();
	} finally {
		host.setSwitchingProject(false);
	}
}

export async function setUniversalWorkspaceRoots(host: WorkspaceOpsHost, roots?: string[]): Promise<void> {
	if (host.stateStore) {
		host.stateStore.saveWorkspaceRoots(host.clientId, host.getCwd(), roots ?? []);
	}
	host.flushSnapshot();
}

export async function refreshUniversalWorktreeInfo(host: WorkspaceOpsHost): Promise<void> {
	const cwd = host.getCwd();
	const info = await getWorktreeContext(cwd);
	if (host.getCwd() !== cwd) return;
	host.setWorktreeInfo(info);
	host.flushSnapshot();
}

export async function removeUniversalWorktree(
	host: WorkspaceOpsHost,
	targetPath: string,
	force = false,
): Promise<void> {
	try {
		await removeWorktree(host.getCwd(), targetPath, force, () => host.getLang() as any);
		await refreshUniversalWorktreeInfo(host);
		host.emitNotice("info", `🗑️ 已移除 Git 工作树：${targetPath}`, `🗑️ Removed Git worktree: ${targetPath}`);
	} catch (err) {
		host.emitNotice(
			"error",
			`移除工作树失败：${(err as Error).message}`,
			`Failed to remove worktree: ${(err as Error).message}`,
		);
	}
}

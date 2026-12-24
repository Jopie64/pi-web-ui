/**
 * 工作区切换、工作树上下文与根目录配置（从 `UniversalSession` 拆出）。
 */
import { randomUUID } from "node:crypto";
import { type ClientStateStore, normalizePathKey } from "../client-state.js";
import type { ServerMessage, WorktreeInfo } from "../../shared/protocol.js";
import { assertEngineWorkspaceSupported } from "../sandbox-engines.js";
import type { SandboxManager } from "../sandbox-service.js";
import { getWorktreeContext, removeWorktree } from "../worktree-service.js";
import type { BaseAgentDriver } from "./driver-base.js";
import { hasUniversalHistoryRow } from "./session-rows.js";
import { cloneUniversalConversation, type UniversalSessionStore } from "./session-store.js";
import type { UniversalConversation, UniversalConversationStats } from "./universal-types.js";

export interface WorkspaceOpsHost {
	readonly clientId: string;
	readonly engine: string;
	readonly sandboxes: SandboxManager;
	readonly store: UniversalSessionStore;
	readonly stateStore?: ClientStateStore;
	readonly conversations: Map<string, UniversalConversation>;
	readonly conversationDrivers: Map<string, BaseAgentDriver>;
	activeConversationId?(): string;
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
	flushSnapshot(forceFull?: boolean): void;
	getLang(): string;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	isHeldElsewhere?(convId: string): boolean;
	resolveConversationAcrossProjects?(id: string): { conv?: UniversalConversation; cwd?: string };
	setCwd?(path: string): Promise<void>;
	emitConversations?(): void;
	send?(msg: ServerMessage): void;
}

export interface UniversalConversationLookup {
	conversations: ReadonlyMap<string, UniversalConversation>;
	store: UniversalSessionStore;
	cwd(): string;
	sessionCwdById: ReadonlyMap<string, string>;
}

/** 按 id 在当前 / 历史项目里找对话（内存 → 当前 cwd 存储 → 记住的 cwd → 全库扫）。 */
export function resolveUniversalConversation(
	host: UniversalConversationLookup,
	id: string,
): { conv?: UniversalConversation; cwd?: string } {
	const cwd = host.cwd();
	const inMem = host.conversations.get(id);
	if (inMem) return { conv: inMem, cwd: inMem.cwd ?? cwd };
	const inCurrent = host.store.loadConversation(cwd, id);
	if (inCurrent) return { conv: inCurrent, cwd };
	const knownCwd = host.sessionCwdById.get(id);
	if (knownCwd && normalizePathKey(knownCwd) !== normalizePathKey(cwd)) {
		const inKnown = host.store.loadConversation(knownCwd, id);
		if (inKnown) return { conv: inKnown, cwd: knownCwd };
	}
	const found = host.store.findConversationById(id);
	if (found) return { conv: cloneUniversalConversation(found.conv), cwd: found.cwd ?? knownCwd };
	return {};
}

/** 新建一条空对话（id / 时间 / 空统计单源）。 */
export function createUniversalConversation(input: {
	cwd: string;
	title: string;
	ephemeral?: boolean;
	stats: UniversalConversationStats;
}): UniversalConversation {
	const now = Date.now();
	return {
		id: `uconv-${now}-${randomUUID().slice(0, 8)}`,
		cwd: input.cwd,
		title: input.title,
		createdAt: now,
		updatedAt: now,
		messages: [],
		isEphemeral: Boolean(input.ephemeral),
		stats: input.stats,
	};
}

/** 选出开局/切项目时可安全落入的默认对话（避开子代理与他端正在写的会话）。 */
export function pickInitialUniversalConversation(
	conversations: readonly UniversalConversation[],
	isHeldElsewhere?: (convId: string) => boolean,
): UniversalConversation | undefined {
	return conversations.find((c) => !c.isSubagent && !isHeldElsewhere?.(c.id));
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

		const existing = host.store.listConversations(path).filter(hasUniversalHistoryRow);
		if (existing.length > 0) {
			// 存储返回的是缓存快照（外壳拷贝）；进内存的活跃对话必须各自独立一份。
			for (const conv of existing) {
				if (host.conversations.has(conv.id)) continue;
				const owned = cloneUniversalConversation(conv);
				if (!owned.cwd) owned.cwd = path;
				host.conversations.set(owned.id, owned);
			}
			const free = pickInitialUniversalConversation(existing, host.isHeldElsewhere);
			if (free) {
				host.activateConversation(host.conversations.get(free.id) ?? cloneUniversalConversation(free));
			} else {
				host.activateConversation(host.createEmptyConversation("新对话"));
			}
		} else {
			const inMemForCwd = Array.from(host.conversations.values()).filter(
				(c) => normalizePathKey(c.cwd ?? path) === normalizePathKey(path),
			);
			const freeMem = pickInitialUniversalConversation(inMemForCwd, host.isHeldElsewhere);
			if (freeMem) {
				host.activateConversation(freeMem);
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
		host.flushSnapshot(true);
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

export async function switchUniversalConversation(
	host: WorkspaceOpsHost,
	id: string,
	notifyTransition = true,
): Promise<boolean> {
	assertEngineWorkspaceSupported(host.sandboxes, host.getCwd(), host.engine);
	if (host.isHeldElsewhere?.(id) && host.activeConversationId?.() !== id) {
		host.emitNotice(
			"warning",
			"这条对话正在另一处打开：请在侧栏「另一处」里点它打开共享视图（不迁移所有权）。",
			'This conversation is open elsewhere: open it from the "elsewhere" row to attach a shared view (no ownership migration).',
		);
		if (notifyTransition) {
			host.send?.({
				type: "transition_progress",
				kind: "conversation",
				target: id,
				phase: "error",
				progress: 100,
				text: "对话在另一处打开，请从「另一处」进入共享视图",
				textEn: "Conversation is open elsewhere; attach from the elsewhere row",
			});
		}
		return false;
	}
	let { conv, cwd: targetCwd } = host.resolveConversationAcrossProjects?.(id) ?? {};
	if (conv && targetCwd && normalizePathKey(targetCwd) !== normalizePathKey(host.getCwd())) {
		await host.setCwd?.(targetCwd);
		conv = host.conversations.get(id) ?? conv;
	}
	if (conv) {
		host.activateConversation(conv);
	} else {
		host.emitNotice(
			"warning",
			"未能找到目标会话，已保持在当前对话",
			"Target conversation not found, staying on current conversation",
		);
		if (notifyTransition) {
			host.send?.({
				type: "transition_progress",
				kind: "conversation",
				target: id,
				phase: "error",
				progress: 100,
				text: "未能找到目标会话",
				textEn: "Target conversation not found",
			});
		}
	}
	host.emitConversations?.();
	// 切对话是权威内容跳变：强制一帧全量，不能依赖「内容没变就跳过」。
	host.flushSnapshot(true);
	void host.refreshSessions();
	return Boolean(conv);
}

export async function switchUniversalSession(host: WorkspaceOpsHost, path: string, sessionId?: string): Promise<void> {
	const targetId = sessionId || path;
	let ok = true;
	if (targetId) {
		ok = await switchUniversalConversation(host, targetId, false);
	} else {
		host.flushSnapshot();
	}
	host.send?.({
		type: "transition_progress",
		kind: "session",
		target: path,
		phase: ok ? "done" : "error",
		progress: 100,
		text: ok ? "会话加载完成" : "未能找到目标会话",
		textEn: ok ? "Session loaded" : "Target conversation not found",
	});
}

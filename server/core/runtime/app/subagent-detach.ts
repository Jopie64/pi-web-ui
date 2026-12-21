/**
 * 脱离父子关系：把一条子代理 / 子会话变成普通独立对话。
 *
 * 四件事都要做，缺一件都会「刷新 / 重启后自动挂回去」：
 *   1. 子转录追加 `keel/subagent-unlink`（append-only，扫描器最后一次写入者胜 → 不再是子代理）；
 *   2. 父转录追加一条 `keel/subagent-child` 墓碑（removed:true → 父行的子代理计数减一）；
 *   3. 运行账本清掉父字段（父对话的 list / resume / steer 不再认它）；
 *   4. 内存里的对话摘掉 parentId、kind 从 child 改回 user（帧立刻变成顶层独立会话）。
 */
import { existsSync } from "node:fs";
import type { Conversation } from "../kernel/conversation/index.js";
import { normalizePathKey } from "../projects-schema.js";
import { getSubagentLedger } from "../subagent-ledger.js";
import {
	SUBAGENT_CHILD_CUSTOM_TYPE,
	SUBAGENT_UNLINK_CUSTOM_TYPE,
	appendSubagentCustomEntry,
	createSubagentChildRecord,
	createSubagentUnlinkRecord,
	readSubagentLinkFromFile,
	sessionIdFromSessionFile,
} from "../subagent-link.js";

export interface DetachSubagentDeps {
	registry: {
		get(id: string): Conversation | undefined;
		list(): readonly Conversation[];
	};
	sessions?: {
		get(id: string): { appendCustomEntry?(customType: string, data?: unknown): void } | undefined;
	};
	transport: () => {
		isClosed(): boolean;
		send(message: { type: "notice"; level: "info" | "warning" | "error"; text: string; textEn: string }): void;
	};
	dataDir: () => string | undefined;
	now: () => number;
	isBackgroundActive?: (conv: Conversation) => boolean;
	flushSnapshot?: () => void;
	refreshSessions?: (cwd?: string) => Promise<unknown> | unknown;
	pushConversations?: () => void;
}

export interface DetachSubagentInput {
	id?: string;
	path?: string;
}

export interface DetachSubagentResult {
	ok: boolean;
	reason?: "not_found" | "not_subagent" | "running";
}

function samefile(a: string, b: string): boolean {
	return normalizePathKey(a) === normalizePathKey(b);
}

function findConvByFile(registry: DetachSubagentDeps["registry"], file: string | undefined): Conversation | undefined {
	if (!file) return undefined;
	try {
		return registry.list().find((conv) => {
			const sessionFile = conv.meta?.sessionFile;
			return typeof sessionFile === "string" && samefile(sessionFile, file);
		});
	} catch {
		return undefined;
	}
}

function appendEntryToTranscript(
	deps: DetachSubagentDeps,
	file: string,
	conv: Conversation | undefined,
	customType: string,
	data: unknown,
): void {
	const opened = conv ? deps.sessions?.get(conv.id) : undefined;
	if (opened && typeof opened.appendCustomEntry === "function") {
		try {
			opened.appendCustomEntry(customType, data);
			return;
		} catch {
			// 已打开的会话写失败就退回直接追加（别让一条 log-only 标记打断脱离操作）。
		}
	}
	appendSubagentCustomEntry(file, customType, data);
}

export async function detachSubagent(
	deps: DetachSubagentDeps,
	input: DetachSubagentInput | string,
): Promise<DetachSubagentResult> {
	const notice = (level: "info" | "warning" | "error", text: string, textEn: string): void => {
		try {
			if (!deps.transport().isClosed()) deps.transport().send({ type: "notice", level, text, textEn });
		} catch {}
	};
	const inputPath = typeof input === "string" ? input : typeof input?.path === "string" ? input.path : undefined;
	const inputId = typeof input === "object" && typeof input?.id === "string" ? input.id : undefined;
	let conv = inputId ? deps.registry.get(inputId) : undefined;
	if (!conv && inputPath) conv = findConvByFile(deps.registry, inputPath);
	let file = inputPath ?? conv?.meta?.sessionFile;
	if (file && !existsSync(file) && conv?.meta?.sessionFile && existsSync(conv.meta.sessionFile)) {
		file = conv.meta.sessionFile;
	}
	if (!file || !existsSync(file)) {
		notice("error", "找不到要脱离的子会话转录文件", "Could not find the subagent transcript to detach");
		return { ok: false, reason: "not_found" };
	}
	const link = readSubagentLinkFromFile(file);
	if (!link) {
		notice("info", "这条会话本来就不在父子关系中", "That conversation is not attached to a parent");
		return { ok: false, reason: "not_subagent" };
	}
	if (conv && (conv.phase === "running" || deps.isBackgroundActive?.(conv) === true)) {
		notice(
			"warning",
			"子代理还在运行，先等它结束或停止再脱离父子关系",
			"The subagent is still running — wait for it to finish or stop it before detaching",
		);
		return { ok: false, reason: "running" };
	}
	// 父转录路径：优先按家谱记录的路径；缺失时用同会话 UUID 在注册表里找父对话。
	let parentFile = link.parentSessionFile;
	if (!parentFile && link.parentSessionId) {
		try {
			const parentConv = deps.registry
				.list()
				.find(
					(c) =>
						c.id === link.parentSessionId ||
						(typeof c.meta?.sessionFile === "string" &&
							sessionIdFromSessionFile(c.meta.sessionFile) === link.parentSessionId),
				);
			parentFile = parentConv?.meta?.sessionFile;
		} catch {}
	}
	// 运行账本：清掉父字段，父对话的 list / resume / steer 不再认这条子代理。
	try {
		const dataDir = deps.dataDir();
		if (dataDir) {
			const ledger = getSubagentLedger(dataDir);
			await ledger.ready();
			const candidate =
				(link.runId ? ledger.read(link.runId) : undefined) ??
				ledger.list().find((r) => typeof r.sessionFile === "string" && samefile(r.sessionFile, file)) ??
				(conv ? ledger.read(conv.id) : undefined);
			if (candidate) {
				ledger.upsert({
					...candidate,
					parentRunId: "",
					parentSessionFile: undefined,
					updatedAt: deps.now(),
				});
			}
		}
	} catch {
		// 账本清理失败不阻断主流程：转录里的 unlink 已经是权威事实，重启后账本挂回也会被家谱判空拦住。
	}
	// 子转录写 unlink；父转录写 removed 墓碑（父行的子代理计数随之减一）。
	const detachedAt = deps.now();
	appendEntryToTranscript(deps, file, conv, SUBAGENT_UNLINK_CUSTOM_TYPE, createSubagentUnlinkRecord({ detachedAt }));
	if (parentFile && existsSync(parentFile)) {
		try {
			const parentConv = findConvByFile(deps.registry, parentFile);
			appendEntryToTranscript(
				deps,
				parentFile,
				parentConv,
				SUBAGENT_CHILD_CUSTOM_TYPE,
				createSubagentChildRecord({
					childSessionFile: file,
					childSessionId: sessionIdFromSessionFile(file),
					...(link.runId ? { runId: link.runId } : {}),
					removed: true,
					createdAt: detachedAt,
				}),
			);
		} catch {
			// 父招牌记失败不逆转脱离：子侧 unlink 生效后，重扫也不会再把它归到父下。
		}
	}
	// 内存里的对话对象：摘掉父边、恢复成普通对话。
	if (conv) {
		try {
			delete conv.meta.parentId;
			if (conv.meta.kind === "child") conv.meta.kind = "user";
		} catch {}
	}
	try {
		deps.flushSnapshot?.();
	} catch {}
	try {
		await deps.refreshSessions?.(conv?.meta?.cwd);
	} catch {}
	try {
		deps.pushConversations?.();
	} catch {}
	notice(
		"info",
		"已脱离父子关系，现在是独立会话",
		"Detached from the parent — this is now an independent conversation",
	);
	return { ok: true };
}

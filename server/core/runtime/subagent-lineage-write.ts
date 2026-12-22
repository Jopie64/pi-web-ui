/**
 * 派发子代理时的家谱落盘：子会话转录写一条 `keel/subagent-link`（父指针的唯一写入源）。
 *
 * 父会话侧的 `keel/subagent-child` 登记表不再写（与子会话 link 重复）：
 * 血缘只认子会话文件里记录的父，旧数据里的登记表在读侧当导入源（家族补全）。
 * 抽出来给 `app/subagent-runtime.ts` 调用，避免运行时装配文件被家谱 IO 撑过 600 行。
 */
import { dirname, isAbsolute, resolve as resolvePath } from "node:path";
import { SUBAGENT_LINK_CUSTOM_TYPE, createSubagentLink, sessionIdFromSessionFile } from "./subagent-link.js";

type AppendCustomEntry = (customType: string, data: unknown) => void;

interface OpenedLike {
	appendCustomEntry?: AppendCustomEntry;
	sessionFile?: string;
	sessionId?: string;
}

interface SessionRegistryLike {
	get?(id: string): OpenedLike | undefined;
}

interface RegistryLike {
	get?(id: string): { meta?: { sessionFile?: string } } | undefined;
	depthUnder?(id: string): number;
}

export function resolveChildSessionDir(input: {
	parentSessionFile?: string;
	extraSessionDir?: unknown;
	spawnCwd?: string;
	fallbackCwd?: string;
}): string | undefined {
	const parentSessionDir = input.parentSessionFile ? dirname(input.parentSessionFile) : undefined;
	const overrideRaw =
		typeof input.extraSessionDir === "string" && input.extraSessionDir.trim()
			? input.extraSessionDir.trim()
			: undefined;
	const overrideDir = overrideRaw
		? isAbsolute(overrideRaw)
			? overrideRaw
			: resolvePath(parentSessionDir || input.spawnCwd || input.fallbackCwd || ".", overrideRaw)
		: undefined;
	return overrideDir || parentSessionDir;
}

export function writeSpawnLineage(
	registryInput: unknown,
	sessionRegistryInput: unknown,
	parentId: string,
	child: { id: string; meta?: { sessionFile?: string; title?: string } },
	openedInput: unknown,
	type: string | undefined,
	now: number,
): void {
	const registry = registryInput as RegistryLike;
	const sessionRegistry = sessionRegistryInput as SessionRegistryLike;
	const opened = openedInput as OpenedLike;
	const parentConv = registry.get?.(parentId);
	const parentSessionFile = parentConv?.meta?.sessionFile;
	try {
		const parentOpened = sessionRegistry.get?.(parentId);
		opened.appendCustomEntry?.(
			SUBAGENT_LINK_CUSTOM_TYPE,
			createSubagentLink({
				parentSessionFile,
				parentSessionId: parentOpened?.sessionId ?? sessionIdFromSessionFile(parentSessionFile),
				parentConvId: parentId,
				depth: (registry.depthUnder?.(parentId) ?? 0) + 1,
				runId: child.id,
				type,
				createdAt: now,
			}),
		);
	} catch {
		// 家谱落盘失败不打断派发（它是持久事实，不是起跑的先决条件）。
	}
}

/**
 * 派发子代理时的家谱落盘：子转录写 `keel/subagent-link`，父转录写 `keel/subagent-child`。
 * 抽出来给 `app/subagent-runtime.ts` 调用，避免运行时装配文件被家谱 IO 撑过 600 行。
 */
import { dirname, isAbsolute, resolve as resolvePath } from "node:path";
import {
	SUBAGENT_CHILD_CUSTOM_TYPE,
	SUBAGENT_LINK_CUSTOM_TYPE,
	createSubagentChildRecord,
	createSubagentLink,
	sessionIdFromSessionFile,
} from "./subagent-link.js";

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
	try {
		const parentOpened = sessionRegistry.get?.(parentId);
		const childFile = opened.sessionFile ?? child.meta?.sessionFile;
		if (parentOpened?.appendCustomEntry && childFile) {
			parentOpened.appendCustomEntry(
				SUBAGENT_CHILD_CUSTOM_TYPE,
				createSubagentChildRecord({
					childSessionFile: childFile,
					childSessionId: sessionIdFromSessionFile(childFile),
					runId: child.id,
					title: child.meta?.title,
					createdAt: now,
				}),
			);
		}
	} catch {}
}

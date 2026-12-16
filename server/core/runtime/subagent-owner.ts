import type { SubagentToolHost } from "./subagents.js";

/**
 * 把宿主工具面绑到固定/动态 owner 身份（`spawn` 的 parentId、`handoff` 的调用者自校验）�? * 从 `subagents.ts` 拆出的叶子：主派发器只保留 re-export，行数棘轮留给工具本体。
 */
export function withSubagentOwner(
	host: SubagentToolHost,
	ownerId: string,
	resolveOwner: () => string = () => ownerId,
): SubagentToolHost {
	return {
		...host,
		spawnSubagent: (
			prompt,
			type,
			cwd,
			templateName,
			model,
			_parentId,
			persist,
			thinking,
			notifyOnDone,
			isolation,
			extra,
			signal,
		) => {
			signal?.throwIfAborted();
			const args: unknown[] = [prompt, type, cwd, templateName, model, resolveOwner(), persist, thinking, notifyOnDone];
			if (isolation !== undefined || extra !== undefined || signal !== undefined) {
				args.push(isolation);
			}
			if (extra !== undefined || signal !== undefined) {
				args.push(extra);
			}
			if (signal !== undefined) args.push(signal);
			return host.spawnSubagent(...(args as Parameters<SubagentToolHost["spawnSubagent"]>));
		},
		handoffSubagent: async (fromRunId, toRunId, payload) => {
			const selfId = resolveOwner();
			if (!selfId) throw new Error("Handoff requires a verified conversation identity.");
			if (fromRunId && fromRunId !== selfId) throw new Error("Handoff source must match the calling conversation.");
			return host.handoffSubagent(selfId, toRunId, payload);
		},
		markSubagentsConsumed: (runIds) => host.markSubagentsConsumed?.(runIds),
		finalizeSubagentWorktree: (convId) => host.finalizeSubagentWorktree?.(convId) ?? Promise.resolve(),
		getActiveConversationId: () => host.getActiveConversationId?.(),
		dismissSubagent: (convId, opts) =>
			host.dismissSubagent?.(convId, opts) ?? Promise.resolve({ ok: false, reason: "unsupported" }),
	};
}

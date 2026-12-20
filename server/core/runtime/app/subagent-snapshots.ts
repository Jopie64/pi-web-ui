/** 子代理快照（本地运行 + 其它客户端运行 + 跨引擎桥）：从 subagent-runtime 抽出，守住 600 行上限。 */
import { deriveSubagentActivity } from "../subagent-activity.js";
import { modelKeyOf } from "../domains/models/project-memory.js";
import { isRunKind, type Conversation } from "../kernel/conversation/index.js";
import type { SubagentSnapshot } from "../subagents.js";
import type { SubagentSnapshotSource } from "../domains/subagents/host.js";
import type { SubagentRegistry, SubagentRecord } from "../domains/subagents/registry.js";
import type { ClientRuntime } from "./client-runtime.js";
import type { ExternalSubagentSupport } from "./subagent-external.js";

function toWireState(state: SubagentRecord["state"] | undefined): SubagentSnapshot["state"] {
	if (state === "failed" || state === "stopped") return "canceled";
	return state ?? "running";
}

export function createSubagentSnapshots(input: {
	runtime: ClientRuntime;
	registry: SubagentRegistry;
	getRuntimes?: () => Iterable<ClientRuntime>;
	external: ExternalSubagentSupport;
}): SubagentSnapshotSource {
	const { runtime, registry, getRuntimes, external } = input;
	const isRun = (conv: Conversation): boolean => isRunKind(conv.meta.kind);

	const snapshotOf = (conv: Conversation, owner: ClientRuntime = runtime): SubagentSnapshot => {
		const record = registry.get(conv.id);
		const opened = owner.options.sessions?.get(conv.id);
		const modelKey = modelKeyOf(opened?.session.model);
		const model = modelKey ? `${modelKey.provider}/${modelKey.id}` : undefined;
		const thinkingLevel = opened?.session.thinkingLevel;
		const messages = opened?.session.messages ?? [];
		return {
			convId: conv.id,
			type: record?.type ?? "general",
			title: record?.title ?? conv.meta.title,
			prompt: record?.prompt ?? conv.meta.title,
			state: toWireState(record?.state),
			streaming: conv.phase === "running",
			messageCount: messages.length,
			output: opened?.session.getLastAssistantText?.() ?? "",
			parentId: record?.parentId || conv.meta.parentId || undefined,
			persisted: !conv.ephemeral,
			...(model ? { model } : {}),
			...(thinkingLevel ? { thinkingLevel } : {}),
			...deriveSubagentActivity(messages),
			...(record?.error ? { error: record.error } : {}),
		};
	};

	return {
		get: (id) => {
			const conv = runtime.registry.get(id);
			if (conv) return isRun(conv) ? snapshotOf(conv, runtime) : undefined;
			if (getRuntimes) {
				for (const other of getRuntimes()) {
					if (other === runtime) continue;
					const otherConv = other.registry.get(id);
					if (otherConv && isRun(otherConv)) return snapshotOf(otherConv, other);
				}
			}
			return external.snapshot(id);
		},
		list: () => {
			const own = runtime.registry
				.list()
				.filter(isRun)
				.map((c) => snapshotOf(c, runtime));
			if (!getRuntimes) {
				external.appendSnapshots(own);
				return own;
			}
			const seen = new Set(own.map((s) => s.convId));
			for (const other of getRuntimes()) {
				if (other === runtime) continue;
				for (const child of other.registry.list().filter(isRun)) {
					if (!seen.has(child.id)) {
						seen.add(child.id);
						own.push(snapshotOf(child, other));
					}
				}
			}
			external.appendSnapshots(own);
			return own;
		},
	};
}

/**
 * 子代理工具里的冷目标接回与续写原会话回执文案。
 * 从 `subagents.ts` 抽出，守住 2100 行预算。
 */
import { pick, type ServerLang } from "./i18n.js";
import type { SubagentResumeResult } from "./subagents.js";

export interface ToolReply {
	content: { type: "text"; text: string }[];
	details: unknown;
}

interface ReviveHost {
	resumeLedgerRun?: (selfId: string, runId: string, message?: string) => Promise<SubagentResumeResult>;
}

function shortId(id: string): string {
	return id.length > 12 ? id.slice(0, 12) + "…" : id;
}

/** 冷目标（重启前已收口的持久子会话）不在内存里：从账本接回原会话再送这一轮；接不回来返回 undefined。 */
export async function reviveColdSteer(
	host: ReviveHost,
	selfId: string | undefined,
	targetId: string,
	message: string,
	getLang: () => ServerLang,
	text: (text: string, details?: unknown) => ToolReply,
): Promise<ToolReply | undefined> {
	if (!selfId || !host.resumeLedgerRun) return undefined;
	const revived = await host.resumeLedgerRun(selfId, targetId, message);
	if (revived.ok) {
		const revivedId = revived.convId ?? targetId;
		if (revived.mode === "relaunch") {
			return text(
				pick(
					getLang(),
					`它重启前已结束且没有可续写的转录；已按账本带原任务与进度重派为新运行 ${shortId(revivedId)}。`,
					`It was cold and had no persisted transcript; relaunched from the run ledger with the old task and progress as new run ${shortId(revivedId)}.`,
					"subagents.steer.revived.relaunch",
				),
				{ steerId: shortId(revivedId), state: "restarted", revived: true, mode: "relaunch" },
			);
		}
		return text(
			pick(
				getLang(),
				`它重启前已结束、不在内存里；已从账本接回原子会话 ${shortId(revivedId)} 并在同一份转录里开始新一轮。`,
				`It was cold (finished before a restart); resumed the same child session ${shortId(revivedId)} from the run ledger with a new turn.`,
				"subagents.steer.revived",
			),
			{ steerId: shortId(revivedId), state: "restarted", revived: true },
		);
	}
	if (revived.error && revived.error !== "not_found") {
		const why =
			revived.error === "parent_missing"
				? pick(
						getLang(),
						'它不在内存里，且账本/家谱对不上当前对话，不能从这里唤回。请用 conversation(action="list") 核对你这一支的子代理。',
						'It is cold and its ledger/lineage does not belong to this conversation, so it cannot be resumed from here. Use conversation(action="list") to check your own children.',
						"subagents.steer.parent.missing",
					)
				: revived.error === "already_resumed"
					? pick(
							getLang(),
							`这条运行已被续跑成 ${shortId(revived.runId ?? "")}，请改用新 id。`,
							`That run was already resumed as ${shortId(revived.runId ?? "")}; use the new id instead.`,
							"subagents.steer.already.resumed",
							{ id: shortId(revived.runId ?? "") },
						)
					: pick(
							getLang(),
							`未能从账本接回（${revived.error}），消息未注入。`,
							`Could not resume from the run ledger (${revived.error}); message not injected.`,
							"subagents.steer.revive.failed",
							{ reason: revived.error },
						);
		return text(why, revived);
	}
	return undefined;
}

export function formatResumeContinue(getLang: () => ServerLang, convId: string, previousState: string): string {
	return pick(
		getLang(),
		`已续写原会话 ${convId}（${previousState} → 新一轮）：还是原来那条子会话、同一份转录，新消息已送进去；跑完照常收口。`,
		`Resumed in place: ${convId} (${previousState} → new turn) — same child conversation and transcript.`,
		"subagents.resume.continue",
		{ convId, state: previousState },
	);
}

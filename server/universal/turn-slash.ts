/**
 * 单轮的**斜杠命令段**：`/subagent…` 派发、`/skill:…` 展开、以及交给引擎/
 * 命令服务的原生命令。从 `universal-session.ts` 的 `prompt()` 原样搬出，
 * 只通过 Host 接口回访会话；判定与文案一律照旧。
 */
import { randomUUID } from "node:crypto";
import { readSkillInstruction } from "../skill-discovery.js";
import { parseSubagentSlash } from "./subagent-slash.js";
import type { PromptAttachment } from "../../shared/protocol.js";
import type { UniversalConversation } from "./universal-types.js";

/** 斜杠段用到的会话表面。 */
export interface UniversalSlashHost {
	lang?: string;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	spawnSubagent(
		prompt: string,
		type: string,
		cwd: string,
		templateName?: string,
		model?: string,
		parentId?: string,
		persist?: boolean,
	): Promise<{ convId: string }>;
	saveConversation(cwd: string, conv: UniversalConversation): Promise<void>;
	flushSnapshot(): void;
	collectSkills(cwd: string): Promise<Array<{ name: string; filePath: string }>>;
	reenterPrompt(
		text: string,
		attachments: PromptAttachment[] | undefined,
		queue: boolean | undefined,
		conv: UniversalConversation,
		rebuiltContext: string,
	): Promise<void>;
	handlesNativeSlash(name: string): boolean;
	execSlash(name: string, args: string): Promise<boolean>;
}

export interface SlashTurnInput {
	text: string;
	slash: { name: string; args: string };
	attachments?: PromptAttachment[];
	queue?: boolean;
	targetConv: UniversalConversation;
	targetCwd: string;
	rebuiltContext: string;
}

/**
 * 执行斜杠命令。返回 `true` 表示这条输入已被消化，调用方必须直接返回
 * （与拆分前每个分支里的 `return` 一一对应）。
 */
export async function runSlashTurn(host: UniversalSlashHost, input: SlashTurnInput): Promise<boolean> {
	const { slash, targetConv, targetCwd } = input;
	if (slash.name === "subagent" || slash.name.startsWith("subagent:")) {
		const lang = host.lang === "zh" ? "zh" : "en";
		const parsed = parseSubagentSlash(slash.name, slash.args, lang);
		if ("error" in parsed) {
			// `parsed.error` 已经是当前语言的可行动提示（含用法），不再拼第二份文案。
			host.emitNotice("warning", parsed.error, parsed.error);
			return true;
		}
		try {
			const { convId } = await host.spawnSubagent(
				parsed.prompt,
				parsed.type,
				targetCwd,
				parsed.template,
				parsed.model,
				undefined,
				parsed.persist,
			);
			// Record the dispatch itself: `/subagent …` is a task instruction, not a pure
			// settings command, so without it the transcript shows a subagent appearing
			// out of nowhere (and the notice above is transient).
			const dispatchNow = Date.now();
			const dispatchConv = targetConv;
			if (dispatchConv) {
				dispatchConv.messages.push({
					id: `u-${dispatchNow}-${randomUUID().slice(0, 6)}`,
					role: "user",
					content: [{ type: "text", text: input.text }],
					timestamp: dispatchNow,
				});
				dispatchConv.updatedAt = dispatchNow;
				if (!dispatchConv.isEphemeral) {
					await host.saveConversation(targetCwd, dispatchConv);
				}
				host.flushSnapshot();
			}
			host.emitNotice(
				"info",
				`已派发子代理（ID: ${convId.slice(0, 8)}），可在左侧对话列表查看其流式进展`,
				`Spawned subagent (${convId.slice(0, 8)}). Track its progress in the left conversation list`,
			);
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err);
			host.emitNotice("error", `派发子代理失败: ${msg}`, `Failed to spawn subagent: ${msg}`);
		}
		return true;
	}
	if (slash.name.startsWith("skill:")) {
		const skillName = slash.name.slice(6);
		const skills = await host.collectSkills(targetCwd);
		const found = skills.find(
			(s) =>
				s.name.toLowerCase() === skillName.toLowerCase() ||
				`skill:${s.name}`.toLowerCase() === slash.name.toLowerCase(),
		);
		if (found) {
			const instruction = readSkillInstruction(found.filePath);
			const skillPrompt = instruction
				? `[Skill: ${found.name}]\n${instruction}\n\n[User Prompt]\n${slash.args || "执行此技能"}`
				: slash.args || input.text;
			await host.reenterPrompt(skillPrompt, input.attachments, input.queue, targetConv, input.rebuiltContext);
			return true;
		}
	}
	// Native CLI commands (e.g. Claude Code's /compact, /init, skills) go to the engine verbatim.
	if (!host.handlesNativeSlash(slash.name)) {
		const handled = await host.execSlash(slash.name, slash.args);
		if (handled) return true;
	}
	return false;
}

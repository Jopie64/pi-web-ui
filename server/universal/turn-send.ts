/**
 * 单轮的**发送段**：把宿主工具接进引擎（进程内 ToolSource / 内部 MCP 二选一）、
 * 拼上并行提醒与认领简报、调用 `sendPrompt`，并在收尾时把临时注册的东西撤干净。
 *
 * 从 `universal-session.ts` 的 `prompt()` 原样搬出：这里不产判定，只按会话给的
 * Host 接口执行；注册/注销与异常收口的顺序与拆分前逐行一致。
 */
import { claimBriefingText, refreshClaimsForTurn, type ParallelPeerView } from "../claim-files-tool.js";
import type { ClaimStore } from "../claim-store.js";
import type { ClientSettings } from "../client-state.js";
import { extractTouches } from "../conversation-touches.js";
import type { TurnContextNote } from "../core/runtime/contracts/turn-context.js";
import { resolveToolBridgeConfig } from "../tool-bridge-settings.js";
import type { PromptAttachment, ToolBridgeEngineId } from "../../shared/protocol.js";
import type { AgentEventSink, BaseAgentDriver } from "./driver-base.js";
import { internalMcpRegistry, type InternalMcpToolDef } from "./internal-mcp.js";
import type { ActiveUniversalTurn } from "./turn-plan.js";
import type { UniversalConversation } from "./universal-types.js";

/**
 * 发送段用到的会话表面。UniversalSession 满足它；显式列出意味着这一段
 * 碰不到与发送无关的会话状态。
 */
export interface UniversalTurnSendHost {
	clientId: string;
	isDisposed(): boolean;
	engine: ToolBridgeEngineId;
	activeTurns: Map<string, ActiveUniversalTurn>;
	guardSink(sink: AgentEventSink, isCurrent: () => boolean, isReachable: () => boolean): AgentEventSink;
	buildGuidance(): string;
	internalMcpUrl(): string | null | undefined;
	getSettingsSnapshot(): ClientSettings | undefined;
	getSettings(): ClientSettings | undefined;
	buildInternalMcpTools(conversationId: string): InternalMcpToolDef[];
	parallelPeers(
		cwd: string,
		conversationId: string,
		clientId: string,
	): Array<ParallelPeerView & { sameClient?: boolean }>;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	turnContextNoteFor(conversationId: string, text: string | undefined): TurnContextNote | undefined;
	claimStore(): ClaimStore | undefined;
	commitTurnContext(conversationId: string, note: TurnContextNote | undefined): void;
	finalizeTurn(turn: ActiveUniversalTurn): void;
}

export interface TurnSendInput {
	conv: UniversalConversation;
	turn: ActiveUniversalTurn;
	driver: BaseAgentDriver;
	sink: AgentEventSink;
	isCurrent: () => boolean;
	isReachable: () => boolean;
	/** 已经过入站整理（技能/附件/重建上下文）的最终提示词。 */
	finalPrompt: string;
	effectiveAttachments: PromptAttachment[];
	effectiveRebuiltContext: string;
}

/**
 * 发送本轮的提示词。行为与拆分前 `prompt()` 里的同名代码段一致：
 * 异常只在本段收口（通知 + `finalizeTurn`），临时注册在 `finally` 里撤销。
 */
export async function sendTurnPrompt(host: UniversalTurnSendHost, input: TurnSendInput): Promise<void> {
	const { conv, turn, driver, sink, isCurrent, isReachable } = input;
	let internalMcpToken: string | null = null;
	let releaseInternalTools: (() => void) | null = null;
	try {
		// Must return: async sink methods (onApprovalRequest wiring, future ones) rely on
		// the value/promise; the original form swallowed it, so callers waited forever.
		const guardedSink = host.guardSink(sink, isCurrent, isReachable);
		driver.setSystemPromptAppendix?.(host.buildGuidance().trim());
		const mcpUrl = host.internalMcpUrl();
		const bridgeConfig = resolveToolBridgeConfig(host.getSettingsSnapshot(), host.engine);
		// 宿主工具进引擎只有一条判据（能不能进程内收），两条运输方式，同一份 `buildInternalMcpTools()`：
		// 进程内 ToolSource 优先，否则才走内部 MCP 端点。`capabilities` 未声明（旧驱动 / 测试 mock）= 没有进程内通道。
		if (driver.capabilities?.inProcessTools) {
			if (bridgeConfig.enabled) {
				driver.setInternalTools?.(host.buildInternalMcpTools(conv.id));
				releaseInternalTools = () => driver.setInternalTools?.(null);
			} else {
				driver.setInternalTools?.(null);
			}
		} else if (bridgeConfig.enabled && mcpUrl && driver.capabilities.mcpTransport === "http") {
			internalMcpToken = internalMcpRegistry.register({
				clientId: host.clientId,
				conversationId: conv.id,
				cwd: turn.cwd,
				listTools: () => host.buildInternalMcpTools(conv.id),
				signal: turn.abortController.signal,
			});
			driver.setInternalMcp?.({ url: mcpUrl, token: internalMcpToken });
		} else {
			driver.setInternalMcp?.(null);
		}
		const parallelOn = host.getSettings()?.parallelReminderEnabled !== false;
		const peers = parallelOn ? host.parallelPeers(turn.cwd, conv.id, host.clientId) : [];
		if (parallelOn && peers.length > 0) {
			const shown = peers
				.map((o) =>
					o.sameClient
						? o.isSubagent
							? `本窗口子代理「${o.title}」`
							: `本窗口「${o.title}」`
						: `另一处「${o.title}」`,
				)
				.slice(0, 3)
				.join("、");
			const more = peers.length > 3 ? `等 ${peers.length} 处` : "";
			host.emitNotice(
				"info",
				`同项目并行提醒：${shown}${more}正在同一项目运行。你可以继续（适合改不同文件），改动同一文件前请先确认；拿不准就等它跑完。`,
				`Parallel-work notice: ${shown}${more ? " and more" : ""} running in the same project. You may continue (fine for different files); confirm before touching the same files, or wait for it to finish when unsure.`,
			);
		}
		// 事实的**位置与去重**口径与内核同源（`contracts/turn-context.ts`）：这里只产原话，
		// 由 `turnContextNoteFor` 记账——同一份事实拼过一次之后不再每轮重复（历史里会堆过期简报，
		// 也白烧 token）。ACP 没有「追加隐藏旁注」的物理形态，正文就是它唯一的落点。
		const claimBriefing = host.turnContextNoteFor(
			conv.id,
			claimBriefingText({
				cwd: turn.cwd,
				self: { convId: conv.id, title: conv.title },
				claims: refreshClaimsForTurn(host.claimStore(), turn.cwd, conv.id),
				peers,
				touches: () => extractTouches(conv.messages as never),
			}),
		);
		const basePrompt = input.effectiveRebuiltContext
			? `${input.effectiveRebuiltContext}\n\n${input.finalPrompt}`
			: input.finalPrompt;
		await driver.sendPrompt(
			claimBriefing ? `${basePrompt}\n\n${claimBriefing.text}` : basePrompt,
			input.effectiveAttachments,
			guardedSink,
		);
		// 送到了才算说过（`sendPrompt` 抛错时这一份事实模型根本没看到，下一轮还要再说）。
		host.commitTurnContext(conv.id, claimBriefing);
	} catch (err: unknown) {
		if (!isCurrent()) return;
		const msg = err instanceof Error ? err.message : String(err);
		host.emitNotice("error", `驱动执行异常: ${msg}`, `Driver execution error: ${msg}`);
		host.finalizeTurn(turn);
	} finally {
		if (internalMcpToken) {
			internalMcpRegistry.unregister(internalMcpToken);
			const active = host.activeTurns.get(conv.id);
			if (!host.isDisposed() && (!active || active === turn)) {
				driver.setInternalMcp?.(null);
			}
		}
		if (releaseInternalTools) {
			const active = host.activeTurns.get(conv.id);
			if (!host.isDisposed() && (!active || active === turn)) releaseInternalTools();
		}
	}
}

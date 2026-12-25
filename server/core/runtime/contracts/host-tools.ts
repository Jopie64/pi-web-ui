import type { PageCallFn } from "./page.js";
import type { PhoneCallFn } from "./phone.js";

/**
 * 工具定义归宿主的那些工具（内核不 import 宿主叶子，只负责「挂给哪个对话」）。
 *
 * 为什么要有这一支端口：`present_files` / `skill` / `schedule` 的实现都在宿主
 * （落盘、磁盘技能发现、调度存储），内核既不能 import 也不能复制判定。所以形状归宿主，
 * 内核只把工具定义塞进会话工具表，交给同一套模式门控与审批。
 *
 * 缺省 = 能力未接：对应工具**不注册**（设置里开关开着也无处可开，绝不留空壳）。
 */

/** 审批档位（与 `protocol.ts` 的 `UiApprovalCategory` 同形；契约层不反向依赖上层）。 */
export interface HostToolApprovalCategory {
	id: string;
	label: string;
	labelEn: string;
}

/** 审批结论（与内核 `ToolApprovalResolution` 同形，多出的 `edit` 由工具按「非拒绝」处理）。 */
export interface HostToolApprovalDecision {
	decision: "approve" | "deny" | "edit";
	reason?: string;
	editedParams?: unknown;
}

/**
 * 需要用户点头的工具（沙盒写回 / 销毁）用的审批回调。
 *
 * 形状与内核 `AskApprovalFn` 的前 7 个参数逐字对齐：内核把自己的审批口按这个窄面递进来，
 * 宿主工具不需要认识审批队列、规则库或渠道。
 */
export type HostToolAskApproval = (
	toolCallId: string,
	toolName: string,
	params: unknown,
	reason?: string,
	reasonEn?: string,
	conversationId?: string,
	category?: HostToolApprovalCategory,
) => Promise<HostToolApprovalDecision>;

export interface HostToolMountContext {
	clientId: string;
	cwd: string;
	conversationId: string;
	/** Bot 私聊身份（有值时表示这是某 Bot 的私聊会话，供 schedule 等工具记录归属）。 */
	botId?: string;
	/** 会话级智能体档案（技能白名单等）；每轮执行现取，配置变更后无需重开会话。 */
	agentProfile?: () => import("./agent-profile.js").ConversationAgentProfile | undefined;
	/** 执行时再读：转录文件可能在开会话之后才分配（`undefined` = 还没落盘）。 */
	sessionFile?(): string | undefined;
	lang(): string;
	/** 需要用户点头的工具（沙盒写回 / 销毁）用它；缺省 = 宿主自己决定不弹。 */
	askApproval?: HostToolAskApproval;
}

/** 内核交给宿主的两件：当前上下文体量（给工具判断）与「登记一次压缩」的回调。 */
export interface ManualCompactionSink {
	stats(): { messageCount: number; estimatedTokens: number };
	enqueue(request: {
		instructions: string;
		focus: string;
		keepRecentTokens?: number;
		summary?: string;
		/** 压完自动续接一轮（见 `manual-compaction.ts` 的 `ManualCompactionRequest.resume`）。 */
		resume?: boolean;
	}): void;
}

/**
 * 「宿主要告诉模型的当前事实」（宿主的**读侧出口**）：返回 `undefined` / 空串 = 这一轮没有新事实。
 *
 * 内核拿到后由 `turn-context.ts` 包成 `{key,text}`，并在**本轮用户消息之后**投放（持久旁注）。
 * 手指纹由内核算：宿主只负责「说什么」，不关心「怎么说、放哪、说没说过了」。
 *
 * `messages` 是这一轮的请求投影（不落盘）：需要「这条对话已经改过哪些文件」的端口用
 * `extractTouches()` 自己算，内核不替它解析。
 */
export type HostTurnContext = (input: { messages: readonly unknown[] }) => string | undefined;

export interface HostToolPorts {
	/** 定时任务（宿主叶子 `server/schedule-agent-tool.ts`）。 */
	schedule?(ctx: HostToolMountContext): unknown;
	/** 把文件/图片呈现给用户（宿主叶子 `server/present-files-tool.ts`）。 */
	presentFiles?(ctx: HostToolMountContext): unknown;
	/** 按名加载技能（宿主叶子 `server/skill-tool.ts`；目录来自磁盘发现 + 设置里的禁用名单）。 */
	skill?(ctx: HostToolMountContext): unknown;
	/** 页内注入脚本（宿主叶子 `server/browser-script-tool.ts`）；与 `browser_page` 共用同一支 pageCall。 */
	browserScript?(ctx: HostToolMountContext, pageCall: PageCallFn): unknown;
	/** 改浏览器自己的新标签页 / 主题（宿主叶子 `server/browser-design-tool.ts`）。 */
	browserDesign?(ctx: HostToolMountContext, pageCall: PageCallFn): unknown;
	/** 并行认领表（宿主叶子 `server/claim-files-tool.ts`；认领表实例是全局单源）。 */
	claimFiles?(ctx: HostToolMountContext & { title: string }): unknown;
	/**
	 * 认领表的**读侧出口**（`server/claim-files-tool.ts` 的 `claimBriefingText`）：每轮开工前把
	 * 「这个项目里别人认领了什么」交给内核，由内核在**本轮用户消息之后**投放成持久旁注
	 * （位置与不变量见 `contracts/turn-context.ts`）。
	 * 缺省 = 不注入（工具照旧能 claim / list，只是模型不会自己想到去问）。
	 */
	claimReminder?(ctx: HostToolMountContext & { title: string }): HostTurnContext | undefined;
	/**
	 * 取回被上下文打包层（Sol-Pi observation pack）外置的工具输出原文
	 * （宿主叶子 `server/obs-recall-tool.ts`）：objects 目录在 agentDir 下，内核不碰文件系统。
	 */
	obsRecall?(ctx: HostToolMountContext): unknown;
	/**
	 * 带 `soft` 参数的内置 `edit` 覆盖（宿主叶子 `server/edit-tool.ts`）：与内置同名，在 `customTools`
	 * 合并时后写覆盖内核 `createGuardedBuiltinTools` 里的 SDK `edit`。
	 */
	editTool?(ctx: HostToolMountContext): unknown;
	/** 画布流水线编辑（宿主叶子 `server/canvas/canvas-agent-tool.ts`；只读 dataDir + cwd）。 */
	canvas?(ctx: HostToolMountContext): unknown;
	/** 全局持久化记忆（宿主叶子 `server/memory/tools.ts`；子代理以 `readOnly: true` 挂载）。 */
	memory?(ctx: HostToolMountContext & { readOnly?: boolean }): unknown;
	/** 系统级决策模型工具（宿主叶子 `server/decision-service.ts`；支持单条与 codemode 批量判定）。 */
	decide?(ctx: HostToolMountContext): unknown;
	/**
	 * 模型主动压缩（宿主叶子 `server/compact-context-tool.ts`）：指令文本归宿主，
	 * 排队与执行归内核（`app/manual-compaction.ts`），所以宿主只把请求交回来。
	 */
	compactContext?(ctx: HostToolMountContext, sink: ManualCompactionSink): unknown;
	/**
	 * Git 工作树（宿主叶子 `server/worktree-tool.ts`）：porcelain 解析 / 脏检查 / 重试 / 路径归一
	 * 全在宿主 `worktree-service`；切工作树 = 换工作区，由宿主经本客户端的会话落地（排队归宿主）。
	 */
	worktree?(ctx: HostToolMountContext): unknown;
	/**
	 * 受管沙盒（宿主叶子 `server/sandbox-tool.ts`）：注册表 / baseline / diff / 写回全在宿主
	 * `SandboxManager`；内核只决定挂给哪个对话，并把审批口递进来。
	 */
	sandbox?(ctx: HostToolMountContext): unknown;
	/**
	 * 改 MCP 配置（宿主叶子 `server/mcp-agent-tool.ts`）：pi 与 DSH 各管自己的 MCP 配置，
	 * 所以**每个引擎各接一份宿主**；Claude/Codex 由各自 CLI 管理，不挂这一件。
	 */
	mcpManage?(ctx: HostToolMountContext): unknown;
	/**
	 * 手机操控（宿主叶子 `server/phone-tool.ts`）：发起端是内核的 UI 桥挂起表（pi）或
	 * universal/dsh 会话自己的 `phoneCall`；工具定义归宿主，内核只把发起端递进来。
	 */
	phone?(ctx: HostToolMountContext, phoneCall: PhoneCallFn): unknown;
	/**
	 * 引擎自带插件体系的行开关（宿主叶子 `server/engine-plugin-tool.ts`）：
	 * profile 组合树与我们的覆盖层都在宿主（`server/dsh-plugin-overlay.ts`），内核不碰文件系统。
	 */
	enginePlugin?(ctx: HostToolMountContext): unknown;
}

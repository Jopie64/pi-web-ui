/**
 * 提问 / 审批 / 计划清单的跨端协议类型。
 * 从 protocol.ts 按域拆出；protocol.ts 继续作为统一出口。
 */

export interface UiQuestionOption {
	label: string;
	description?: string;
	preview?: string;
}

export interface UiQuestion {
	id: string;
	question: string;
	header?: string;
	detail?: string;
	options?: UiQuestionOption[];
	multiSelect?: boolean;
}

export interface DeviceTaskInteractionBinding {
	taskId: string;
	attemptId: string;
	roomId: string;
	botId: string;
	deviceId: string;
}
export interface DeviceTaskInteraction extends DeviceTaskInteractionBinding {
	id: string;
	kind: "question" | "approval";
	createdAt: number;
	deadline?: number;
	questions?: UiQuestion[];
	toolName?: string;
	paramsPreview?: string;
	reason?: string;
}
export interface DeviceTaskInteractionAnswer {
	taskId: string;
	attemptId: string;
	interactionId: string;
	answers?: QuestionAnswer[];
	cancelled?: boolean;
	decision?: "approve" | "deny";
}

export interface QuestionAnswer {
	id: string;
	selected: string[];
	custom?: string;
}

export interface UiPendingQuestion {
	owner?: string;
	global?: boolean;
	createdAt?: number;
	id: string;
	questions: UiQuestion[];
	deadline?: number;
	conversationId?: string;
	conversationTitle?: string;
}

export interface UiQueuedQuestion extends UiPendingQuestion {
	owner: string;
	rootConversationId?: string;
	createdAt: number;
	audience?: "user" | "parent";
	/** Project directory of the source conversation; cross-project rows are labelled with it. */
	cwd?: string;
}

export interface UiActionSuggestion {
	id: string;
	label: string;
	prompt: string;
}

export interface UiApprovalCategory {
	id: string;
	label: string;
	labelEn: string;
}

export interface UiApprovalRule {
	id: string;
	enabled: boolean;
	tools: string[];
	field: "command" | "path" | "params";
	match: "regex" | "glob" | "contains" | "prefix" | "outside_workspace";
	value: string;
	action: "ask" | "deny" | "allow";
	label: string;
	labelEn?: string;
	reason?: string;
	reasonEn?: string;
	categoryId?: string;
	builtin?: boolean;
}

export interface UiApprovalPolicyState {
	conversationId?: string;
	allowAll: boolean;
	categories: UiApprovalCategory[];
}

export interface UiApprovalHit {
	ruleId: string;
	label: string;
	labelEn?: string;
	field: "command" | "path" | "params";
	index: number;
	length: number;
	text: string;
}

export interface UiToolApproval {
	owner?: string;
	global?: boolean;
	id: string;
	createdAt?: number;
	toolCallId: string;
	toolName: string;
	params: Record<string, unknown> | unknown;
	reason?: string;
	reasonEn?: string;
	category?: UiApprovalCategory;
	hits?: UiApprovalHit[];
	parentTool?: string;
	conversationId?: string;
	conversationTitle?: string;
	/** Engine-issued approval (e.g. Claude Code) that has no durable rule store behind it:
	 *  the dialog must not offer "always allow for this conversation", because answering it
	 *  once cannot persist anything. */
	scopeless?: boolean;
	/**
	 * 审批对话框是否给「编辑后执行」。只有**真能把改后的参数送回工具执行**的通道才是 `true`：
	 * pi 内核的 `editedParams`（`tool-guards` / approval 插件）与 Claude Code 的 `updatedInput`。
	 *
	 * ACP `session/request_permission` 只能回 optionId，协议里没有 `updatedInput`——编辑了也是
	 * 按原参数执行。这类引擎必须留空：省略即「不给编辑」，缺省必须是假的，绝不能让一个
	 * 忘了声明的引擎重新长出「编辑后按原参数执行」的假按钮。
	 */
	argsEditable?: boolean;
}

export type PlanStepStatus = "pending" | "in_progress" | "done" | "failed";

export interface PlanStep {
	id: string;
	content: string;
	status: PlanStepStatus;
}

export interface PlanState {
	steps: PlanStep[];
	activeStepId?: string | null;
	/** Markdown-formatted plan (e.g. Claude Code ExitPlanMode approved plan). */
	markdown?: string;
	updatedAt?: number;
	/**
	 * `plans.json` 这份缓存镜像自哪条转录事件（issue #979）。
	 * 只作游标：真值仍是会话转录里的 `plan/update` 事件；游标不在当前分支时缓存判废。
	 */
	sourceEntryId?: string;
}

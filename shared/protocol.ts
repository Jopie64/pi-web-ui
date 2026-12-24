/**
 * 跨端协议的统一出口。
 *
 * 类型按域拆在 `protocol-*.ts`（设备中心 / UI / 客户端消息 / 服务端消息 / 插件 / 设置 / canvas …），
 * 这里只保留全协议共用的核心原语，并 re-export 各域文件；server 与 web 一律从本模块导入，
 * 不要直接引域文件（单源出口）。
 */

// ---- 各域协议 ----
export type * from "./protocol-device.js";
export type * from "./protocol-ui.js";
export type * from "./protocol-native-cli.js";
export type * from "./protocol-canvas.js";
export type * from "./protocol-background.js";
export { BG_TASK_NOTIFICATION_TYPE, JOB_TASK_PREFIX } from "./protocol-background.js";
export type * from "./protocol-client-messages.js";
export type * from "./protocol-remote.js";
export type * from "./protocol-sessions.js";
export type * from "./protocol-session-tree.js";
export type * from "./session.js";
export type * from "./protocol-questions.js";
export type * from "./protocol-files.js";
export type * from "./protocol-models.js";
export type * from "./protocol-conversations.js";
export type * from "./protocol-skills.js";
export type * from "./protocol-server-messages.js";
export type { PromptAttachment, QueuedImageRef, QueuedPromptAttachment, TextQuote } from "./protocol-attachments.js";
export type { SchedulerRunInfo, SchedulerTaskInput, SchedulerTaskView } from "./protocol-scheduler.js";

// ---- 核心原语（各域共用）----
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export type QueueMode = "all" | "one-at-a-time";

export type ContextCategory =
	"systemPrompt" | "memoryFiles" | "tools" | "skills" | "toolResults" | "messages" | "other";
export interface ContextCategoryUsage {
	category: ContextCategory;
	tokens: number;
}

export interface SamplingOverrides {
	profile?: "default" | "gemma4";
	thinkingEnabled?: boolean;
	thinkingEffort?: "low" | "medium" | "high";
	preserveThinking?: boolean;
}

export type UpdateItemKind = "webui" | "pi-core" | "package" | "git-extension" | "plugin" | "engine";

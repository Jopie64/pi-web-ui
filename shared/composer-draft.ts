import type { QueuedPromptAttachment } from "./protocol-attachments.js";

/** 对外（快照 / 恢复）的草稿形状：没有 `updatedAt`，`attachments` 恒为数组。 */
export interface ComposerDraftValue {
	text: string;
	attachments: QueuedPromptAttachment[];
	ts: number;
}

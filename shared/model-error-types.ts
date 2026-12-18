/** 模型错误分类的线上投影类型：server 端负责分类，web 端只读形状。 */

export type ModelErrorKind = "gateway" | "auth" | "quota" | "model" | "stall" | "unknown";

/** 自动重试次数（对齐 SDK `auto_retry_start/end` 的 attempt / maxAttempts）。 */
export interface ModelRetrySummary {
	attempt: number;
	maxAttempts: number;
}

/** 快照/UI 投影：分类结果（不带 raw——原文已经在 `errorMessage` 上）+ 收尾时固定下来的重试次数。 */
export interface ModelErrorReport {
	kind: ModelErrorKind;
	status?: number;
	summary: string;
	retries?: ModelRetrySummary;
}

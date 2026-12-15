/**
 * 工具的「用户可见效果由谁渲染」登记表（单源，前后端共用）。
 *
 * 为什么需要这张表：#1189 里 `present_files` 被模型放进 `codemode` 脚本调用，沙箱执行成功、
 * 回执也写了「已展示」，而界面上没有卡片。根因不是漏了一行 `exposure`，而是「这张卡片必须由
 * **顶层** toolCall 的 `details` 渲染」这个事实没有任何可被检查的登记处——前端按名字分支渲染、
 * 工具定义不知道、引擎把一切非 `hidden` 工具交给脚本。于是每新增一个卡片类工具都会再踩一次。
 *
 * 判据只有一句：**它的用户可见效果是否只由顶层 toolCall 的 `details` 渲染**。
 * - `transcript-card`：只由顶层卡片渲染 ⇒ 脚本里调用等于静默（本表把它们钉成 `model-only`）。
 * - `transcript-event`：效果走独立帧（例如 `plan_update` 发 `plan_updated`），嵌套调用照样更新界面，
 *   因此**不受**这条约束。
 *
 * 为什么住在 `shared/`：前端要据它分派卡片、内核与引擎要据它推导 `exposure`，从前端 import
 * `server/**` 需要白名单，而这里只是一份纯数据 + 纯函数。
 *
 * 「改名漏改」由 `tests/unit/ui-surface-tools.test.ts` 对 `tool-names.ts` 的集合断言兜住。
 */
export type ToolSurface = "transcript-card" | "transcript-event";

/**
 * 三个名字在这里各写一次（`shared/` 不许反向依赖 `server/`）：与 `server/core/contracts/tool-names.ts`
 * 的一致性由守卫断言，改名漏一边会当场红。
 */
export const PRESENT_FILES_TOOL_NAME = "present_files";
export const ASK_USER_QUESTION_TOOL_NAME = "ask_user_question";
export const AGENT_BOT_TOOL_NAME = "agent_bot";

export const TOOL_SURFACES = {
	[PRESENT_FILES_TOOL_NAME]: "transcript-card",
	[ASK_USER_QUESTION_TOOL_NAME]: "transcript-card",
	[AGENT_BOT_TOOL_NAME]: "transcript-card",
} as const satisfies Record<string, ToolSurface>;

/** 登记过的卡片类工具名（联合类型：忘了登记 = 这里就没有这个键）。 */
export type TranscriptCardToolName = {
	[K in keyof typeof TOOL_SURFACES]: (typeof TOOL_SURFACES)[K] extends "transcript-card" ? K : never;
}[keyof typeof TOOL_SURFACES];

/** 卡片类工具：只能顶层调用（嵌套调用没有任何界面可见的落点）。 */
export function isTranscriptCardTool(name: string | null | undefined): boolean {
	return typeof name === "string" && (TOOL_SURFACES as Record<string, ToolSurface>)[name] === "transcript-card";
}

/** 卡片类工具名（前端卡片分派与守卫测试共用这一份，禁止各处再写 `name === "x"`）。 */
export const TRANSCRIPT_CARD_TOOL_NAMES: readonly TranscriptCardToolName[] = (
	Object.keys(TOOL_SURFACES) as TranscriptCardToolName[]
).filter((name) => TOOL_SURFACES[name] === "transcript-card");

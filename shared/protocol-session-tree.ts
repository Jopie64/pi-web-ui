/**
 * 会话树导航（`/tree`）的跨端协议类型。
 *
 * 职责：树视图 DTO（服务端现算、只读）与导航结果回执；客户端只渲染、不重算结构与语义。
 * 边界：不落盘（树是转录的投影）；不进 `ChatState`（只有 feature store 消费它）。
 */

/** 过滤口径：默认（对话节点 + 压缩/分支总结 + display 自定义） / 全部 / 仅提问。 */
export type SessionTreeFilter = "default" | "all" | "user";

export type SessionTreeEntryKind = "message" | "compaction" | "branch_summary" | "custom" | "other";

export interface SessionTreeEntry {
	id: string;
	kind: SessionTreeEntryKind;
	/** 仅 `kind === "message"` 有意义：user / assistant / toolResult … */
	role?: string;
	/** 单行预览（服务端已截断）；空串时由界面按 `kind` / `tools` 给本地化兜底文案。 */
	preview: string;
	/** 该条消息里的工具调用名（去重、最多 3 个）；无正文时界面拿它当预览。 */
	tools?: string[];
	/** 毫秒时间戳；条目没有可用时间时缺省。 */
	timestamp?: number;
	label?: string;
	/** 在当前叶链（root → leaf）上。 */
	active: boolean;
	/** 被过滤掉的后代数量（界面显示「+N 条被折叠」）。 */
	hidden: number;
	/**
	 * 跳到这条会弃掉多少条条目（旧叶 → 与目标的公共祖先之间，与 SDK
	 * `collectEntriesForBranchSummary()` 同口径）；「先总结」的条数直接读它，界面不重算。
	 */
	abandons: number;
	/** 跳转这条会把文本回填编辑器（user 消息 / 自定义消息）——语义由服务端判定，界面不重算。 */
	fillsEditor: boolean;
	children: SessionTreeEntry[];
}

export interface SessionTreeView {
	conversationId: string;
	leafId: string | null;
	/** 会话已开且引擎提供了条目树；`false` = 空态（界面不报错）。 */
	supported: boolean;
	/** 现在可以做「先总结被弃路径」（需要模型且引擎支持导航）。 */
	canSummarize: boolean;
	/** 转录条目总数（不含 label 元数据）。 */
	total: number;
	/** 当前叶在第几层（叶链长度；无叶为 0）。 */
	depth: number;
	filter: SessionTreeFilter;
	roots: SessionTreeEntry[];
}

/** 导航回执：只在回复 `navigate_session_tree` 时出现（`get_session_tree` 的回复没有它）。 */
export interface SessionTreeNavigateResult {
	ok: boolean;
	/** 成功且目标是 user / 自定义消息：文本回填编辑器（与 pi 的 `/tree` 同语义）。 */
	editorText?: string;
}

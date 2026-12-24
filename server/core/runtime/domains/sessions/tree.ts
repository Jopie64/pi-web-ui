/**
 * 会话树（`/tree`）的域：读树 + 跳转，两件事。
 *
 * 职责：`get_session_tree` / `navigate_session_tree` 的唯一实现，帧（`session_tree`）由本域自己出。
 * 边界：
 * - 跳转只调 `MessageEditSession.navigateTree()`（SDK 的 `AgentSession.navigateTree()` 直通）：
 *   在飞校验、分支总结、改叶、label、上下文重算全在 SDK 里，本域**不**拼 `branch()` / 总结提示词。
 * - 读树是只读现算（`allEntries()` 原始条目），不 append、不改叶、不写盘。
 * - 不带总结的跳转只在本次运行内有效（`branch()` 只改内存游标；重开文件仍是文件里最后一条）。
 *   带总结的跳转会落一条 `branch_summary`，重开后仍停在目标分支。
 */
import type { ConversationId } from "../../contracts/ids.js";
import type { MessageEditSession } from "../../contracts/turns.js";
import type { Conversation, ConversationRegistry } from "../../kernel/conversation/index.js";
import type { ServerMessage, SessionTreeFilter, SessionTreeView } from "../../../../../shared/protocol.js";
import { restoreLeaf } from "./leaf.js";
import { buildSessionTree, effectiveLeafId, entryChain } from "./session-tree-model.js";

export interface SessionTreeOptions {
	registry: ConversationRegistry<Conversation>;
	/** 按对话取编辑窄面（条目树）；缺省 = 会话实体未接（帧回 `supported:false`，不抛）。 */
	editorOf?(conversationId: ConversationId): MessageEditSession | undefined;
	notice(level: "info" | "warning" | "error", text: string, textEn: string): void;
	emit(msg: ServerMessage): void;
	/** 跳转后会话列表失效（消息条数变了，与回滚同一收尾）。 */
	sessionsChanged?(conversationId: ConversationId): void;
	flushSnapshot(): void;
}

export interface SessionTreeNavigateInput {
	entryId: string;
	conversationId?: string;
	summarize?: boolean;
	/** 分支总结的自定义提示词（只 summarize 时有效；空串 = 用默认提示词）。 */
	customInstructions?: string;
	label?: string;
	filter?: SessionTreeFilter;
}

export interface SessionTreeHandlers {
	/** 读树：**恒出帧**（找不到会话也回一帧 `supported:false`，界面才不会一直转圈）。 */
	getSessionTree(conversationId?: string, filter?: SessionTreeFilter): void;
	/** 跳转：回一帧带 `result` 的 `session_tree`（`ok` 决定界面关不关面板）。 */
	navigateSessionTree(input: SessionTreeNavigateInput): Promise<void>;
}

function normalizeFilter(value: unknown): SessionTreeFilter {
	return value === "all" || value === "user" ? value : "default";
}

/** 组装视图：引擎没给条目树 = `supported:false` 的空视图（不报错、不编造）。 */
function viewOf(
	conversationId: string,
	editor: MessageEditSession | undefined,
	filter: SessionTreeFilter,
): SessionTreeView {
	const entries = editor?.allEntries?.();
	if (!editor || !entries) {
		return {
			conversationId,
			leafId: null,
			supported: false,
			canSummarize: false,
			total: 0,
			depth: 0,
			filter,
			roots: [],
		};
	}
	// 叶指针可能停在 label 这类元数据条目上：树的「当前节点」要往上找到第一个真节点。
	const leafId = effectiveLeafId(entries, editor.leafId());
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	return {
		conversationId,
		leafId,
		supported: true,
		// 总结要模型：没有可用模型时开关置灰，而不是跳转后才报错。
		canSummarize: typeof editor.navigateTree === "function" && editor.model != null,
		total: entries.filter((entry) => entry.type !== "label").length,
		depth: entryChain(byId, leafId).filter((id) => byId.get(id)?.type !== "label").length,
		filter,
		roots: buildSessionTree({ entries, leafId, filter }),
	};
}

export function createSessionTreeHandlers(options: SessionTreeOptions): SessionTreeHandlers {
	const resolve = (conversationId?: string) => {
		const conv = conversationId ? options.registry.get(conversationId) : options.registry.activeConv();
		return conv ? { conv, editor: options.editorOf?.(conv.id) } : undefined;
	};

	return {
		getSessionTree(conversationId, filter) {
			const wanted = normalizeFilter(filter);
			const target = resolve(conversationId);
			const id = target?.conv.id ?? conversationId ?? options.registry.activeId() ?? "";
			options.emit({ type: "session_tree", view: viewOf(id, target?.editor, wanted) });
		},

		async navigateSessionTree(input) {
			const filter = normalizeFilter(input.filter);
			const target = resolve(input.conversationId);
			const conversationId = target?.conv.id ?? input.conversationId ?? options.registry.activeId() ?? "";
			const editor = target?.editor;
			if (!target || !editor || typeof editor.navigateTree !== "function") {
				options.notice("error", "当前引擎不支持会话树", "This engine does not support the session tree");
				options.emit({ type: "session_tree", view: viewOf(conversationId, editor, filter), result: { ok: false } });
				return;
			}
			const previousLeaf = editor.leafId();
			const token = editor.sessionToken();
			// 跨 await 只认稳定值：会话被切走/换掉后不再碰新会话，也不刷它的帧。
			const stillCurrent = (): boolean =>
				options.registry.get(target.conv.id) === target.conv &&
				options.editorOf?.(target.conv.id)?.sessionToken() === token;
			const reply = (result: { ok: boolean; editorText?: string }): void =>
				options.emit({ type: "session_tree", view: viewOf(conversationId, editor, filter), result });
			try {
				const instructions = input.customInstructions?.trim();
				const outcome = await editor.navigateTree(input.entryId, {
					...(input.summarize !== undefined ? { summarize: input.summarize } : {}),
					...(instructions ? { customInstructions: instructions } : {}),
					...(input.label !== undefined ? { label: input.label } : {}),
				});
				if (!stillCurrent()) {
					reply({ ok: false });
					return;
				}
				if (outcome.cancelled || outcome.aborted) {
					options.notice("info", "已取消跳转", "Navigation cancelled");
					reply({ ok: false });
					return;
				}
				// 先刷对话（叶变了 → 非纯追加 → 出全量），再回执树：面板关掉时消息已经就位。
				options.flushSnapshot();
				options.sessionsChanged?.(target.conv.id);
				reply({ ok: true, ...(outcome.editorText !== undefined ? { editorText: outcome.editorText } : {}) });
			} catch (error) {
				if (stillCurrent()) restoreLeaf(editor, previousLeaf);
				options.notice(
					"error",
					`跳转失败：${(error as Error).message}`,
					`Navigation failed: ${(error as Error).message}`,
				);
				reply({ ok: false });
			}
		},
	};
}

/**
 * 会话树（`/tree`）的前端状态：唯一的外部 store（同 `rollback-state` 模式，不进 `ChatState`）。
 *
 * 职责：开关面板、过滤、选中、折叠、总结/标签草稿，以及收发 `session_tree` 帧；回填编辑器走既有
 * `pi-web:fill` 事件（输入框回填的唯一通道）。
 * 边界：树结构与语义（谁在活动路径、能否回填、能否总结）全由服务端给，这里**不重算**；
 *       主 reducer 不参与，面板关闭后帧只更新视图、不产生副作用。
 */
import { useSyncExternalStore } from "react";
import { appSend } from "../../app-globals";
import type { ServerMessage, SessionTreeEntry, SessionTreeFilter, SessionTreeView } from "../../types";

type SessionTreeFrame = Extract<ServerMessage, { type: "session_tree" }>;

export interface SessionTreeState {
	open: boolean;
	view: SessionTreeView | null;
	loading: boolean;
	/** 跳转在飞（按钮转圈并禁用）。 */
	busy: boolean;
	filter: SessionTreeFilter;
	selected: string | null;
	collapsed: ReadonlySet<string>;
	summarize: boolean;
	/** 分支总结的自定义提示词（只在 summarize 时随跳转发出去；空串 = 用默认提示词）。 */
	instructions: string;
	label: string;
	/** 打开时那条会话；用来丢掉切走之后的陈旧帧。 */
	requestedConversationId: string | null;
}

const INITIAL: SessionTreeState = Object.freeze({
	open: false,
	view: null,
	loading: false,
	busy: false,
	filter: "default",
	selected: null,
	collapsed: new Set<string>(),
	summarize: false,
	instructions: "",
	label: "",
	requestedConversationId: null,
});

let state: SessionTreeState = INITIAL;
const listeners = new Set<() => void>();

function setState(patch: Partial<SessionTreeState>): void {
	state = { ...state, ...patch };
	for (const listener of listeners) listener();
}

function hasNode(nodes: readonly SessionTreeEntry[], id: string): boolean {
	for (const node of nodes) {
		if (node.id === id) return true;
		if (hasNode(node.children, id)) return true;
	}
	return false;
}

/** 选中项没了（换过滤 / 换会话）就回落到当前叶：树打开时总有「你在哪」可看。 */
function pickSelection(view: SessionTreeView, current: string | null): string | null {
	if (current && hasNode(view.roots, current)) return current;
	return view.leafId;
}

function requestTree(conversationId: string | null, filter: SessionTreeFilter): void {
	appSend({
		type: "get_session_tree",
		...(conversationId ? { conversationId } : {}),
		filter,
	});
}

/** 打开面板并读树（`/tree` 命令与面板入口共用这一个）。 */
export function openSessionTree(conversationId?: string): void {
	const requested = conversationId ?? state.requestedConversationId ?? null;
	setState({ open: true, loading: true, requestedConversationId: requested });
	requestTree(requested, state.filter);
}

export function closeSessionTree(): void {
	setState({ open: false, loading: false, busy: false });
}

export function setSessionTreeFilter(filter: SessionTreeFilter): void {
	if (filter === state.filter) return;
	const open = state.open;
	setState({ filter, ...(open ? { loading: true } : {}) });
	if (open) requestTree(state.requestedConversationId, filter);
}

export function selectSessionTreeNode(id: string): void {
	if (state.busy || state.selected === id) return;
	setState({ selected: id });
}

export function toggleSessionTreeNode(id: string): void {
	const next = new Set(state.collapsed);
	if (next.has(id)) next.delete(id);
	else next.add(id);
	setState({ collapsed: next });
}

export function setSessionTreeSummarize(value: boolean): void {
	setState({ summarize: value });
}

export function setSessionTreeLabel(value: string): void {
	setState({ label: value });
}

export function setSessionTreeInstructions(value: string): void {
	setState({ instructions: value });
}

export function jumpSessionTree(): void {
	const { busy, selected, view, filter, requestedConversationId, summarize, label, instructions } = state;
	if (busy || !selected || !view?.supported || selected === view.leafId) return;
	setState({ busy: true });
	appSend({
		type: "navigate_session_tree",
		entryId: selected,
		...(requestedConversationId ? { conversationId: requestedConversationId } : {}),
		...(summarize ? { summarize: true } : {}),
		...(summarize && instructions.trim() ? { customInstructions: instructions.trim() } : {}),
		...(label.trim() ? { label: label.trim() } : {}),
		filter,
	});
}

function fillComposer(text: string): void {
	if (typeof window === "undefined" || !text) return;
	window.dispatchEvent(new CustomEvent("pi-web:fill", { detail: text }));
}

/** 收 `session_tree` 帧（帧路由的唯一入口）。 */
export function receiveSessionTree(msg: SessionTreeFrame): void {
	const { view, result } = msg;
	// 切走之后才到的帧：不是给现在这个面板的，丢掉。
	if (state.requestedConversationId && view.conversationId !== state.requestedConversationId) return;
	const patch: Partial<SessionTreeState> = {
		view,
		loading: false,
		requestedConversationId: view.conversationId || state.requestedConversationId,
	};
	patch.selected = pickSelection(view, state.selected);
	let editorText: string | undefined;
	if (result) {
		// 只有我们发过跳转（busy）才认回执：关闭面板后到达的迟到回执不产生副作用。
		if (state.busy) {
			patch.busy = false;
			if (result.ok) {
				patch.open = false;
				patch.summarize = false;
				patch.instructions = "";
				patch.label = "";
				editorText = result.editorText;
			}
		}
	}
	setState(patch);
	if (editorText) fillComposer(editorText);
}

/** 切换对话 / 引擎时清空：陈旧的树不该被操作。 */
export function resetSessionTree(): void {
	state = { ...INITIAL, filter: state.filter };
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function useSessionTreeState(): SessionTreeState {
	return useSyncExternalStore(
		subscribe,
		() => state,
		() => state,
	);
}

/** 当前快照（React 之外的读取口：单测与诊断用）。 */
export function getSessionTreeState(): SessionTreeState {
	return state;
}

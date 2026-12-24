/**
 * Responsibility: 把「正文 token ⇔ 附件」的配对接到输入框上：按键整块删除、编辑后的对账、
 *   以及删除 / 改名两个 sink 的注册。
 * Invariants: 一次操作只删一处 token + 一条附件（同名靠 LIFO 配对）；删除 token 的正文改动
 *   与附件列表改动永远一起发生，不存在「正文没了、chip 还在」或反之。
 * Boundaries: 不持有附件存储（在 `use-chat-attachments`），不定义 token 形状（`composer-tokens`）。
 */
import {
	useEffect,
	useRef,
	type Dispatch,
	type KeyboardEvent as ReactKeyboardEvent,
	type MutableRefObject,
	type RefObject,
	type SetStateAction,
} from "react";
import { attachmentKey } from "../../composer-gate";
import { registerRemoveTokenSink, registerRenameTokenSink } from "../../composer-bridge";
import {
	attachmentToken,
	removeTokenOnce,
	renameTokenOnce,
	resolveTokenAfterCaret,
	resolveTokenBeforeCaret,
} from "../../composer-tokens";

/** 与 `ComposerAttachmentItem` 兼容的最小投影：只关心配对需要的字段。 */
export interface AttachmentTokenItem {
	path: string;
	name?: string;
	mode?: string;
	quote?: unknown;
	key?: string;
	conversationId?: string;
	sessionPath?: string;
	terminalId?: string;
	lines?: { start: number; end: number };
}

export interface RemoveAttachmentOptions {
	/** 正文里的 token 已经由调用方删掉了（例如整块删除），这里只删附件。 */
	keepToken?: boolean;
}

export interface UseComposerAttachmentTokensOptions {
	attachments: readonly AttachmentTokenItem[];
	text: string;
	setText: Dispatch<SetStateAction<string>>;
	taRef: RefObject<HTMLTextAreaElement | null>;
	menuTextRef: MutableRefObject<string>;
	noteComposerEdit: (value: string) => void;
	onRemoveAttachment: (key: string, options?: RemoveAttachmentOptions) => void;
}

/** 附件数组里最后一条用这个 token 的（与正文从尾部删的顺序一致）。 */
function lastIndexForToken(items: readonly AttachmentTokenItem[], token: string): number {
	for (let i = items.length - 1; i >= 0; i -= 1) if (attachmentToken(items[i]) === token) return i;
	return -1;
}

export function useComposerAttachmentTokens({
	attachments,
	text,
	setText,
	taRef,
	menuTextRef,
	noteComposerEdit,
	onRemoveAttachment,
}: UseComposerAttachmentTokensOptions) {
	// sink 只注册一次：回调要读的永远是最新一份，经 latest 取，不重注册。
	const latest = useRef({ setText, menuTextRef, noteComposerEdit });
	latest.current = { setText, menuTextRef, noteComposerEdit };
	const textRef = useRef(text);
	textRef.current = text;
	const attachmentsRef = useRef(attachments);
	attachmentsRef.current = attachments;

	const applyText = (next: string) => {
		const { setText, menuTextRef, noteComposerEdit } = latest.current;
		textRef.current = next;
		menuTextRef.current = next;
		setText(next);
		noteComposerEdit(next);
	};

	useEffect(() => {
		// chip 的 ✕：附件已由调用方删掉，这里只负责正文里那一个 token（同名还有别的就不动）
		registerRemoveTokenSink((token) => {
			const next = removeTokenOnce(textRef.current, token);
			if (next !== null) applyText(next);
		});
		// 标注改名：token 跟着附件的新名字走，不留孤儿
		registerRenameTokenSink((from, to) => {
			const next = renameTokenOnce(textRef.current, from, to);
			if (next !== null) applyText(next);
		});
		return () => {
			registerRemoveTokenSink(null);
			registerRenameTokenSink(null);
		};
	}, []);

	/** 退格 / Delete 打在 token 上：整块删，并同步删掉对应附件。返回 true = 已处理。 */
	const tryDeleteToken = (e: ReactKeyboardEvent<HTMLTextAreaElement>): boolean => {
		if (e.key !== "Backspace" && e.key !== "Delete") return false;
		if (e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) return false;
		const ta = taRef.current;
		if (!ta || ta.selectionStart !== ta.selectionEnd) return false;
		const pos = ta.selectionStart ?? 0;
		const current = textRef.current;
		const list = attachmentsRef.current;
		const known = list.map(attachmentToken).filter((t): t is string => !!t);
		const hit =
			e.key === "Backspace"
				? resolveTokenBeforeCaret(current.slice(0, pos), pos, known)
				: resolveTokenAfterCaret(current.slice(pos), pos, known);
		if (!hit) return false;
		e.preventDefault();
		applyText(current.slice(0, hit.tokenStart) + current.slice(hit.tokenEnd));
		requestAnimationFrame(() => taRef.current?.setSelectionRange(hit.tokenStart, hit.tokenStart));
		if (hit.token) {
			const index = lastIndexForToken(list, hit.token);
			if (index >= 0) onRemoveAttachment(attachmentKey(list[index]), { keepToken: true });
		}
		return true;
	};

	/**
	 * 用户编辑正文后对账：被**完整**删掉的 token（选区删除、剪切、整段替换）对应的附件一起删。
	 * 只认前后缀差异里真正消失的那一段，插入 / 改字都不会误删。
	 */
	const dropAttachmentsRemovedByEdit = (previous: string, next: string): void => {
		if (previous === next) return;
		let head = 0;
		const min = Math.min(previous.length, next.length);
		while (head < min && previous[head] === next[head]) head += 1;
		let tail = 0;
		while (tail < min - head && previous[previous.length - 1 - tail] === next[next.length - 1 - tail]) tail += 1;
		let removed = previous.slice(head, previous.length - tail);
		if (!removed) return;
		const list = attachmentsRef.current;
		for (let i = list.length - 1; i >= 0; i -= 1) {
			const token = attachmentToken(list[i]);
			if (!token) continue;
			const at = removed.lastIndexOf(token);
			if (at < 0) continue;
			removed = removed.slice(0, at) + removed.slice(at + token.length);
			onRemoveAttachment(attachmentKey(list[i]), { keepToken: true });
		}
	};

	return { tryDeleteToken, dropAttachmentsRemovedByEdit };
}

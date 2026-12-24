/**
 * Responsibility: 输入框附件的唯一正文表示（token），以及正文 token 与附件配对的唯一规则。
 * Invariants: 插入与删除共用 `attachmentToken()` 的同一个字符串；一次删除只动正文里一处
 *   （从尾部），所以同名附件靠出现次数配对、不会互相误伤。
 * Boundaries: 纯函数，不碰 React，也不持有附件数组；调用方负责真正增删附件。
 */

export interface TokenAttachmentLike {
	path?: string;
	name?: string;
	mode?: string;
	quote?: unknown;
}

/**
 * 附件在正文里的原子替代；`null` = 这类附件不该有 token。
 *
 * 引用卡片（`quote`）例外：它的内容是用户选中的原文，再插一遍 token 等于把正文抄两遍。
 * 页面 / 画布 / 对话引用用名字（与 `@` 菜单插进正文的文字一致），其余用路径、没路径退回名字
 * （粘贴的图片 / 剪贴板文件只有名字）。
 */
export function attachmentToken(a: TokenAttachmentLike): string | null {
	if (a.mode === "quote" || a.quote) return null;
	const name = (a.name ?? "").trim();
	if (a.mode === "page" || a.mode === "canvas" || a.mode === "conversation") return name ? `@${name}` : null;
	const base = (a.path ?? "").trim() || name;
	return base ? `@${base}` : null;
}

export interface TokenHit {
	/** token（含 `@`）在正文里的区间。 */
	tokenStart: number;
	tokenEnd: number;
	/** 命中的附件 token；没有对应附件的手打 `@提及` 为 undefined（照样整块删）。 */
	token?: string;
}

/** 手打的 `@提及`：没有对应附件时也整块删，但不牵动附件。 */
const GENERIC_MENTION = /(^|[\s(（"'"“‘[【])(@[^\s@,.;:!?，。！？)\]】」]+)(\s?)$/;

/**
 * 光标前（Backspace）紧邻的 token。最长匹配优先：`@a/b.ts` 不会被较短的 `@a` 抢先。
 * token 前面必须是边界，`mail@host` 这类邮箱不算提及。
 */
export function resolveTokenBeforeCaret(before: string, pos: number, tokens: readonly string[]): TokenHit | null {
	if (pos <= 0 || !before) return null;
	let best: { token: string; start: number } | null = null;
	for (const token of tokens) {
		if (!token) continue;
		const withSpace = before.endsWith(`${token} `);
		if (!withSpace && !before.endsWith(token)) continue;
		const start = pos - token.length - (withSpace ? 1 : 0);
		if (start > 0 && /[\w.\-/]/.test(before[start - 1])) continue;
		if (!best || token.length > best.token.length) best = { token, start };
	}
	if (best) return { tokenStart: best.start, tokenEnd: pos, token: best.token };
	const gm = GENERIC_MENTION.exec(before);
	if (!gm) return null;
	return { tokenStart: pos - gm[2].length - gm[3].length, tokenEnd: pos };
}

/** 光标后（Delete）紧邻的 token；与 Backspace 对称，但不猜手打的 `@提及`。 */
export function resolveTokenAfterCaret(after: string, pos: number, tokens: readonly string[]): TokenHit | null {
	if (!after) return null;
	let best: string | null = null;
	for (const token of tokens) {
		if (token && after.startsWith(token) && (!best || token.length > best.length)) best = token;
	}
	return best ? { tokenStart: pos, tokenEnd: pos + best.length, token: best } : null;
}

/** 删掉正文里最后一次出现的 token（含紧邻的一个空格）；返回 null = 没找到。 */
export function removeTokenOnce(text: string, token: string): string | null {
	if (!token) return null;
	const at = text.lastIndexOf(token);
	if (at < 0) return null;
	let start = at;
	let end = at + token.length;
	const hadTrailing = text[end] === " ";
	if (hadTrailing) end += 1;
	else if (start > 0 && text[start - 1] === " ") start -= 1;
	// token 在行尾：后面那个空格删掉后，前面那个也成了尾随空格，一起收掉
	if (hadTrailing && end === text.length && start > 0 && text[start - 1] === " ") start -= 1;
	return text.slice(0, start) + text.slice(end);
}

/** 把最后一次出现的 token 改名（图片标注后名字变了）；返回 null = 没找到或无需改。 */
export function renameTokenOnce(text: string, from: string, to: string): string | null {
	if (!from || !to || from === to) return null;
	const at = text.lastIndexOf(from);
	if (at < 0) return null;
	return text.slice(0, at) + to + text.slice(at + from.length);
}

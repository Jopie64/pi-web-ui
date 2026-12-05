/**
 * 「复制文本到剪贴板」的唯一入口。
 *
 * 浏览器里复制文本只有两条路，顺序固定：
 *   1. `navigator.clipboard.writeText`（安全上下文 + 用户手势内可用）；
 *   2. 降级：临时 `textarea` + `document.execCommand("copy")`。
 *
 * 判定与降级只允许写在这里。调用点一律 `await copyText(text)` 拿布尔值再决定
 * toast/计时反馈，**不要各自再 catch 或再写一份兜底**（不同实现会让「复制成功」
 * 在某些页面失灵而不自知）。守卫：`tests/unit/clipboard-single-source.test.ts`。
 *
 * 注意：图片复制（`navigator.clipboard.write` + `ClipboardItem`，见
 * `components/SaveImageDialog.tsx` / `image-preview-actions.ts`）是另一种能力，不走这里。
 */

/** 降级路径：临时 textarea + execCommand("copy")。同步返回是否成功，不抛。 */
export function fallbackCopyText(text: string): boolean {
	if (typeof document === "undefined") return false;
	try {
		const ta = document.createElement("textarea");
		ta.value = text;
		ta.style.position = "fixed";
		ta.style.left = "-9999px";
		ta.style.top = "-9999px";
		ta.setAttribute("readonly", "");
		document.body.appendChild(ta);
		ta.select();
		const ok = document.execCommand("copy");
		document.body.removeChild(ta);
		return ok;
	} catch {
		return false;
	}
}

/** 复制文本：优先 Clipboard API，失败降级 execCommand。**不抛**，只回是否成功。 */
export async function copyText(text: string): Promise<boolean> {
	if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
		try {
			await navigator.clipboard.writeText(text);
			return true;
		} catch {
			return fallbackCopyText(text);
		}
	}
	return fallbackCopyText(text);
}

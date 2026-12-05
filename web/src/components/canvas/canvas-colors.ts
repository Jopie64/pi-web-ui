/**
 * canvas-colors.ts — 画布主题色的**兜底色单源**。
 *
 * 画布内联 style / SVG 属性一律直接写 `var(--accent)`（浏览器负责解析，跟随主题），
 * 只有「拿不到 CSS 作用域」的场景才需要具体色值：
 *   · PNG 导出：html-to-image 把节点克隆进 <foreignObject>，`:root` 上的自定义属性
 *     不在克隆树里，`var()` 可能解析失败；
 *   · 将来的 canvas 2d 绘制：上下文不认 CSS 变量。
 *
 * 这里的兜底值必须与 `web/src/styles.css` 的 `--accent` 默认值保持一致——
 * 守卫 `tests/unit/canvas-accent-single-source.test.ts` 双向锁定，任一边改动即红。
 * 历史上画布把兜底写死成另一支亮紫（比主题色更亮、更偏品红），导出图与界面因此是两个主题色。
 * 漂移字面量已由守卫全量扫描封禁，本文件也不许出现。
 */

/** 与 `web/src/styles.css` 的 `--accent` 默认值同源（守卫锁定）。 */
export const CANVAS_ACCENT_FALLBACK = "#8b5cf6";

/** 与 `web/src/styles.css` 的 `--accent-contrast` 默认值同源（守卫锁定）。 */
export const CANVAS_ACCENT_CONTRAST_FALLBACK = "#ffffff";

/**
 * 读当前作用域下真正生效的令牌值；无 DOM / 令牌缺失时退回兜底常量。
 * 主题（如 `themes/*.css`）会覆盖 `--accent`，导出时必须取生效值而不是默认值。
 */
export function resolveCanvasColorVar(name: string, fallback: string, element?: Element | null): string {
	const host = element ?? (typeof document === "undefined" ? null : document.documentElement);
	if (!host || typeof getComputedStyle !== "function") return fallback;
	const value = getComputedStyle(host).getPropertyValue(name).trim();
	return value || fallback;
}

/** 离屏/导出根节点需要显式落地的画布主题令牌（值已解析，可直接 setProperty）。 */
export function canvasExportColorVars(element?: Element | null): Record<string, string> {
	return {
		"--accent": resolveCanvasColorVar("--accent", CANVAS_ACCENT_FALLBACK, element),
		"--accent-contrast": resolveCanvasColorVar("--accent-contrast", CANVAS_ACCENT_CONTRAST_FALLBACK, element),
	};
}

import { expect } from "vitest";
import { page } from "vitest/browser";

export const VIEWPORTS = {
	desktop: { width: 1280, height: 900 },
	narrow: { width: 640, height: 800 },
	mobile: { width: 390, height: 844 },
} as const;

export type ViewportPreset = keyof typeof VIEWPORTS;

export async function setViewport(preset: ViewportPreset): Promise<{ width: number; height: number }> {
	const size = VIEWPORTS[preset];
	await page.viewport(size.width, size.height);
	return size;
}

/** 断言整个文档无横向溢出（对应 `tests/scratch/` 常见的 overflow-probe）。 */
export function assertNoHorizontalOverflow(maxWidth = document.documentElement.clientWidth): void {
	expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(maxWidth);
}

/** 断言元素在当前视口内且具备真实非零排版尺寸。 */
export function assertVisibleGeometry(el: Element, viewportWidth: number): DOMRect {
	const rect = el.getBoundingClientRect();
	expect(rect.width).toBeGreaterThan(0);
	expect(rect.height).toBeGreaterThan(0);
	expect(rect.left).toBeGreaterThanOrEqual(-1);
	expect(rect.right).toBeLessThanOrEqual(viewportWidth + 1);
	return rect;
}

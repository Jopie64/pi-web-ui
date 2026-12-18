import { lockAxis } from "./swipe-drawer";

export const WORKSPACE_SWIPE_COMMIT_PX = 64;
export const WORKSPACE_SWIPE_FLICK_PX = 40;
export const WORKSPACE_SWIPE_FLICK_MS = 300;

export interface WorkspaceSwipeRelease {
	dx: number;
	dy: number;
	durationMs: number;
}

/** 一次横滑该切到哪个工作区：-1 上一个、1 下一个、0 不切。向左滑 = 下一个。 */
export function workspaceSwipeDelta(input: WorkspaceSwipeRelease): -1 | 0 | 1 {
	if (lockAxis(input.dx, input.dy) !== "horizontal") return 0;
	const distance = Math.abs(input.dx);
	const flick = input.durationMs <= WORKSPACE_SWIPE_FLICK_MS && distance >= WORKSPACE_SWIPE_FLICK_PX;
	if (!flick && distance < WORKSPACE_SWIPE_COMMIT_PX) return 0;
	return input.dx < 0 ? 1 : -1;
}

/**
 * 起点是否落在自身可横滚的元素里（代码块、表格、横向预览）。
 * 是的话横滑属于原生滚动，不能被工作区切换抢走。
 */
export function isHorizontallyScrollable(el: Element | null): boolean {
	for (let node = el; node; node = node.parentElement) {
		if (!(node instanceof HTMLElement)) continue;
		if (node.scrollWidth <= node.clientWidth + 4) continue;
		const overflowX = getComputedStyle(node).overflowX;
		if (overflowX === "auto" || overflowX === "scroll") return true;
	}
	return false;
}

/** 循环取列表里的下一个元素；当前不在列表里就从头开始，列表为空返回 null。 */
export function cycleItem<T>(items: readonly T[], currentIndex: number, delta: number): T | null {
	if (items.length === 0) return null;
	if (currentIndex < 0) return items[0] ?? null;
	return items[(((currentIndex + delta) % items.length) + items.length) % items.length] ?? null;
}

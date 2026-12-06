/**
 * 全局界面字号缩放（issue #1100）的**唯一事实源**：值、档位、持久化、快捷键与让路登记都在这里。
 *
 * 落地按平台分（同一份值，两种应用方式）：
 * - Web：写 `--ui-scale`，`web/src/styles/ui-scale.css` 的 `--fs-*` 令牌与根 `font-size` 都乘它
 *   （只放大文字与 em/rem，几何不动）；
 * - 桌面壳：整窗 Chromium 缩放（`piDesktop.uiScale.set`），此时**不再**写 `--ui-scale`，
 *   否则文字会被放大两次。壳比前端旧（没有该桥）时自动退回 CSS 令牌路径。
 * 画布 / 文件预览这类自带缩放的视图用 `registerZoomKeyOwner()` 登记，快捷键在此让路。
 */
import { useSyncExternalStore } from "react";
import { getDesktopUiScaleBridge } from "./desktop";

export const UI_SCALE_STORAGE_KEY = "pi-web-ui:ui-scale";
export const UI_SCALE_MIN = 0.75;
export const UI_SCALE_MAX = 2;
export const DEFAULT_UI_SCALE = 1;
/** 档位梯子：Ctrl+=/- 逐档走，与 Chromium 自己的缩放梯子一致。 */
export const UI_SCALE_STEPS = [0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;

export function normalizeUiScale(raw: unknown): number {
	const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
	if (!Number.isFinite(n)) return DEFAULT_UI_SCALE;
	return Math.round(Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, n)) * 100) / 100;
}

export function loadUiScale(): number {
	try {
		const raw = localStorage.getItem(UI_SCALE_STORAGE_KEY);
		return raw === null ? DEFAULT_UI_SCALE : normalizeUiScale(raw);
	} catch {
		return DEFAULT_UI_SCALE;
	}
}

let cached: number | null = null;
const listeners = new Set<() => void>();

function subscribe(onStoreChange: () => void): () => void {
	listeners.add(onStoreChange);
	return () => {
		listeners.delete(onStoreChange);
	};
}

function getSnapshot(): number {
	if (cached === null) cached = loadUiScale();
	return cached;
}

export function useUiScale(): number {
	return useSyncExternalStore(subscribe, getSnapshot);
}

/** 应用当前倍率：Web 走 CSS 令牌，桌面壳走整窗缩放（两选一，禁叠加）。 */
export function applyUiScale(scale: number): void {
	const norm = normalizeUiScale(scale);
	if (typeof document !== "undefined") {
		const root = document.documentElement;
		root.dataset.uiScale = norm.toFixed(2);
		const bridge = getDesktopUiScaleBridge();
		if (bridge) root.style.removeProperty("--ui-scale");
		else root.style.setProperty("--ui-scale", String(norm));
		if (bridge) void bridge.set(norm).catch(() => {});
	}
	cached = norm;
	for (const l of listeners) l();
}

export function saveUiScale(scale: number): void {
	const norm = normalizeUiScale(scale);
	try {
		localStorage.setItem(UI_SCALE_STORAGE_KEY, String(norm));
	} catch {}
	applyUiScale(norm);
}

/**
 * CSS 之外的字号消费点：xterm 的字号是 JS 选项而不是 CSS，只能按同一份倍率算出来再喂进去
 * （`web/src/components/TermXterm.tsx`）。终端里跑的程序按 cols/rows 排版，所以改字号后
 * 调用方必须重新 fit + 告诉 PTY 新尺寸。画布 / 文件预览自带缩放，不走这里。
 */
export function scaledFontPx(basePx: number, scale: number = getSnapshot()): number {
	return Math.round(basePx * normalizeUiScale(scale) * 10) / 10;
}

function ladderStep(current: number, dir: 1 | -1): number {
	if (dir > 0) return UI_SCALE_STEPS.find((s) => s > current + 1e-6) ?? UI_SCALE_STEPS[UI_SCALE_STEPS.length - 1];
	const lower = [...UI_SCALE_STEPS].reverse().find((s) => s < current - 1e-6);
	return lower ?? UI_SCALE_STEPS[0];
}

export function stepUiScale(dir: 1 | -1): void {
	saveUiScale(ladderStep(getSnapshot(), dir));
}

export function resetUiScale(): void {
	saveUiScale(DEFAULT_UI_SCALE);
}

/**
 * 「本视图自己接管缩放键」的登记处：画布（Ctrl+0 = 适应视图）这类视图挂载期登记，
 * 全局快捷键见到就整体让路——否则同一个 Ctrl+0 会既复位字号又复位视图。
 */
const zoomKeyOwners = new Set<string>();

export function registerZoomKeyOwner(id: string): () => void {
	zoomKeyOwners.add(id);
	return () => {
		zoomKeyOwners.delete(id);
	};
}

export function hasZoomKeyOwner(): boolean {
	return zoomKeyOwners.size > 0;
}

/**
 * Web 端的缩放键。桌面壳里这层收不到按键（主进程先 preventDefault 并按
 * `desktop/window-shortcuts.ts` 把档位转过来），两边共用同一个 stepUiScale。
 */
export function installUiScaleShortcuts(): () => void {
	if (typeof window === "undefined") return () => {};
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.defaultPrevented || event.isComposing || event.altKey) return;
		if (!event.ctrlKey && !event.metaKey) return;
		if (hasZoomKeyOwner()) return;
		const key = event.key;
		const dir = key === "=" || key === "+" ? 1 : key === "-" || key === "_" ? -1 : null;
		if (dir) {
			event.preventDefault();
			stepUiScale(dir);
			return;
		}
		if (key === "0" && !event.shiftKey) {
			event.preventDefault();
			resetUiScale();
		}
	};
	window.addEventListener("keydown", onKeyDown);
	return () => window.removeEventListener("keydown", onKeyDown);
}

/** 启动口：同步应用已存倍率（首帧就是用户要的字号），再挂快捷键与壳侧转发。 */
export function initUiScale(): () => void {
	applyUiScale(loadUiScale());
	const bridge = getDesktopUiScaleBridge();
	const offStep = bridge?.onStep?.((step) => {
		if (!Number.isFinite(step) || step === 0) resetUiScale();
		else stepUiScale(step > 0 ? 1 : -1);
	});
	const offKeys = installUiScaleShortcuts();
	return () => {
		offKeys();
		offStep?.();
	};
}

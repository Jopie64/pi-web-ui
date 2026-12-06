/**
 * 窗口级快捷键的**唯一判定处**（`desktop/browser-host.ts` 的 `attachShortcuts()` 只负责执行）。
 *
 * 为什么单独一个文件：桌面壳的键盘事件只到「发键的那个 webContents」，所以窗口级快捷键必须在主进程
 * 逐视图挂载（Agent 视图 / 每个标签页 / 壳页面）。挂在哪儿是三处，**判定只能有一处**——否则每加一个
 * 键就要在 if/else 链里挑一个「必须排在某个门槛之前」的位置，后人重构一次顺序就静默失效。
 *
 * 这里的 `matchWindowShortcut()` 是纯函数：输入一条 `before-input-event` 的按键与当前上下文，输出该做
 * 什么（或 null = 不管）。行为由 `tests/unit/window-shortcuts.test.ts` 钉住，改键位只需改表 + 用例。
 *
 * 规则顺序即优先级，逐条写明：
 *   1. 只认 keyDown（keyUp 由 Chromium 自己收）
 *   2. 刷新 `F5` / `Ctrl+R`（不带修饰键）——相机位更早，因为 F5 本身不带修饰键
 *   3. 缩放 `Ctrl+=` / `Ctrl+-` / `Ctrl+0`——壳自绘窗框（标签栏/地址栏）不缩放，与 Chrome 一致；
 *      Agent 视图（应用本体）转给界面改「全局字号」（`web/src/ui-scale.ts`），标签页仍是页面缩放
 *   4. `Ctrl+L` / `Ctrl+K` 聚焦地址栏，`Ctrl+T` 新标签，`Ctrl+W` 关标签（Agent 模式下交给页面自己）
 *   5. `Ctrl+Shift+1/2/3` 切 browser / agent / split
 */
export type BrowserShortcutMode = "browser" | "agent" | "split";

/** `before-input-event` 里用到的字段（Electron `Input` 的子集，便于单测直接构造）。 */
export interface ShortcutInput {
	type: string;
	key: string;
	control: boolean;
	meta: boolean;
	shift: boolean;
	alt: boolean;
	isAutoRepeat?: boolean;
}

/** 判定上下文：谁发的键 + 当前界面模式。 */
export interface ShortcutContext {
	/** 发键的 webContents 是 Agent 视图（内核界面）。 */
	agentView: boolean;
	/** 发键的 webContents 是壳页面（自绘窗框：标签栏 / 地址栏 / 面板入口）。 */
	shellView: boolean;
	mode: BrowserShortcutMode;
}

export type WindowShortcut =
	/** 重载：Agent 视图刷自己，其余（标签页、壳页面）刷当前标签。 */
	| { action: "reload" }
	/** 内容缩放：`delta` 为 0 表示复原。只作用于内容视图，壳窗框不参与。 */
	| { action: "zoom"; delta: number }
	/**
	 * 应用级字号缩放（#1100）：`step` 为 0 表示复原。只发给 Agent 视图——
	 * 那份倍率是持久化的界面设置，壳据此缩放整窗，标签页不走这条。
	 */
	| { action: "ui-scale"; step: number }
	/** 缩放键落在壳窗框上：吞掉按键，且不让 Chromium 的菜单加速键反手缩放窗框。 */
	| { action: "swallow" }
	| { action: "focus-address" }
	| { action: "new-tab" }
	| { action: "close-tab" }
	| { action: "mode"; mode: BrowserShortcutMode };

const MODE_BY_DIGIT: Record<string, BrowserShortcutMode> = { "1": "browser", "2": "agent", "3": "split" };

/**
 * 一条按键对应哪个动作。返回 null 表示「窗口不接管」，事件照常进页面。
 * 纯函数：不读全局状态，不看时间，不发 IPC —— 单元测试可以直接喂输入。
 */
export function matchWindowShortcut(input: ShortcutInput, context: ShortcutContext): WindowShortcut | null {
	if (input.type !== "keyDown") return null;
	const withCommand = input.control || input.meta;

	// 1) 刷新。按住不放不连刷（浏览器也不会）：isAutoRepeat 直接吞掉。
	if (input.key === "F5" || (withCommand && !input.alt && !input.shift && input.key.toLowerCase() === "r")) {
		return input.isAutoRepeat ? { action: "swallow" } : { action: "reload" };
	}
	if (!withCommand) return null;

	const key = input.key.toLowerCase();

	// 2) 缩放。Chromium 隐藏菜单里放大的加速键是 `CmdOrCtrl+Plus`，而美式键盘上 `+` 本身就是
	//    `Shift+=`，主行的 Ctrl+= 匹配不到它 —— 于是只有缩小能用。这里自己接管，键位与浏览器一致。
	//    壳窗框（标签栏/地址栏）不缩放：窗框放大而页面不动是 Chromium 里不存在的状态。
	if (key === "=" || key === "+") return zoom(0.5, context);
	if (key === "-" || key === "_") return zoom(-0.5, context);
	if (key === "0" && !input.shift) return zoom(0, context);

	// 3) 视图动作
	if (key === "l" || key === "k") return { action: "focus-address" };
	if (key === "t") return { action: "new-tab" };
	// Agent 模式下 Ctrl+W 属于内核界面自己（关对话/关标签由它决定），窗口不抢
	if (key === "w" && context.mode !== "agent" && !context.agentView) return { action: "close-tab" };

	// 4) 模式切换
	if (input.shift && MODE_BY_DIGIT[key]) return { action: "mode", mode: MODE_BY_DIGIT[key] };

	return null;
}

function zoom(delta: number, context: ShortcutContext): WindowShortcut | null {
	if (context.shellView) return { action: "swallow" };
	// Agent 视图就是应用本体：缩放属于「应用级字号」（#1100），转给界面改同一份持久化设置，
	// 壳再按该值缩放整窗。标签页里的页面仍按浏览器语义做页面缩放。
	if (context.agentView) return { action: "ui-scale", step: delta === 0 ? 0 : delta > 0 ? 1 : -1 };
	return { action: "zoom", delta };
}

/**
 * 缩放档位（`webContents.setZoomLevel`）：与 Chromium 菜单角色的 0.5 步长一致，
 * 两端限在 level -2 ~ 6（≈0.69x ~ 2.99x，1.2^level）。
 */
export const ZOOM_LEVEL_MIN = -2;
export const ZOOM_LEVEL_MAX = 6;

/** 把档位夹到范围内并对齐两位小数（连续加减不产生 0.30000000000000004 这类脏值）。 */
export function clampZoomLevel(level: number): number {
	return Math.min(ZOOM_LEVEL_MAX, Math.max(ZOOM_LEVEL_MIN, Number(level.toFixed(2))));
}

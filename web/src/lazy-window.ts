/**
 * 对话列表的「布局几何」纯函数单源。
 *
 * 三条不变量（docs/archive/streaming-stability.md）：显隐判定只有一份规则、占位高度只来自高度缓存、
 * 高度一旦测过就是布局真值。**这里不碰 DOM**：读取几何与施加 `scrollTop` 补偿都在
 * `use-lazy-window.ts` 一处完成——所以本文件可被单测穷举。
 */

export interface Rect {
	top: number;
	bottom: number;
}

export interface Viewport {
	top: number;
	bottom: number;
}

export type VisibilityChange = "enter" | "leave" | null;

function intersects(box: Rect, vp: Viewport): boolean {
	return box.top < vp.bottom && box.bottom > vp.top;
}

/**
 * 显隐判定的唯一规则（进入挂载带 → enter；离开更宽的卸载带 → leave）。
 *
 * 双阈值是**迟滞**：同一帧里刚挂上的项不会因为自身变高而被立刻卸载，否则
 * 「挂载 → 高度变化 → 出带 → 卸载 → 高度回退」会自激。`always` 永不参与。
 */
export function visibilityDecision(args: {
	box: Rect;
	mounted: boolean;
	always: boolean;
	mountViewport: Viewport;
	unmountViewport: Viewport;
}): VisibilityChange {
	if (args.always) return null;
	if (args.mounted) return intersects(args.box, args.unmountViewport) ? null : "leave";
	return intersects(args.box, args.mountViewport) ? "enter" : null;
}

export function applyVisibilityDelta(
	prev: ReadonlySet<string>,
	show: readonly string[],
	hide: readonly string[],
): Set<string> {
	if (show.length === 0 && hide.length === 0) return prev as Set<string>;
	let changed = false;
	const next = new Set(prev);
	for (const id of show) {
		if (next.delete(id)) changed = true;
	}
	for (const id of hide) {
		if (!next.has(id)) {
			next.add(id);
			changed = true;
		}
	}
	return changed ? next : (prev as Set<string>);
}

export function pickAlways(
	msgs: readonly { id: string; role: string; customType?: string }[],
	heights: ReadonlyMap<string, number>,
	budget: number,
): Set<string> {
	const out = new Set<string>();
	let acc = 0;
	for (let i = msgs.length - 1; i >= 0; i--) {
		if (i < msgs.length - 1 && acc >= budget) break;
		const m = msgs[i];
		out.add(m.id);
		acc += heights.get(m.id) ?? estimateMessageHeight(m.role, m.customType);
	}
	return out;
}

export function estimateMessageHeight(role: string, customType?: string): number {
	switch (role) {
		case "user":
			return 72;
		case "assistant":
			return 280;
		case "toolResult":
			return 8;
		case "custom":
			return customType === "file" ? 96 : 72;
		default:
			return 60;
	}
}

export interface HeightEntry {
	h: number;
	len: number;
}

/**
 * 切出来的片的高度估算（只依赖内容：同样的内容 → 同样的切分 → 同样的估算）。
 * 不用实测值参与切分，否则切分点会随滚动变化，身份就散了。
 */
export function estimateContentHeight(blocks: number, chars: number): number {
	return 48 + blocks * 24 + Math.round(chars / 12);
}

const FP_KEYS = ["text", "thinking", "argumentsText", "output", "command"] as const;

interface FingerprintBlock {
	type?: string;
	text?: string;
	thinking?: string;
	argumentsText?: string;
	output?: string;
	command?: string;
}

export function contentFingerprint(m: { content: readonly FingerprintBlock[] }): number {
	let n = 0;
	for (const b of m.content) {
		if (b.type === "image") n += 1;
		for (const k of FP_KEYS) {
			const v = b[k];
			if (typeof v === "string") n += v.length;
		}
	}
	return n;
}

/**
 * 占位高度 = **补偿基准**。
 *
 * 同一个函数既决定「没挂上时撑多高」，也决定「挂上后要把视口补多少」：只要两侧调用口径一致，
 * 显隐对布局就零影响（未测过时两者都等于 `estimate`）。指纹不一致（内容被编辑）时回退估算，
 * 避免用旧高度撑错位置。
 */
export function getPlaceholderHeight(
	id: string,
	fingerprint: number,
	cache: ReadonlyMap<string, HeightEntry>,
	estimate: number,
): number {
	const e = cache.get(id);
	return e && e.len === fingerprint ? e.h : estimate;
}

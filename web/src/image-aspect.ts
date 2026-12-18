/**
 * 图片自然尺寸缓存（#1205）：同一 src 卸载后重新挂载时先按已知宽高占位，
 * 浏览器不用等解码再重排，滚动补偿也不会被每张图的延迟布局打断。
 */
const sizes = new Map<string, { w: number; h: number }>();
const MAX_ENTRIES = 500;

export function rememberImageSize(src: string, w: number, h: number): void {
	if (!src || !(w > 0) || !(h > 0)) return;
	if (sizes.size >= MAX_ENTRIES) {
		const oldest = sizes.keys().next().value;
		if (oldest !== undefined) sizes.delete(oldest);
	}
	sizes.set(src, { w, h });
}

export function rememberedImageSize(src: string): { w: number; h: number } | undefined {
	return src ? sizes.get(src) : undefined;
}

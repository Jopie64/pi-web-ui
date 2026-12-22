/**
 * 渠道会话标记（`keel/channel`）：对话来自哪个渠道插件（`qq` / `wechat` / `feishu` …）。
 *
 * 为什么落盘：渠道对话可能被浏览器打开、被重启/历史重扫，所有权也会随宿主变化——
 * 只看运行时 owner（`plugin:*`）只能给「别处行」认亲，历史行 / 本地行就丢了渠道标签。
 * 载体与会话名 / 子代理家谱同一种写法：转录里一条 log-only 的 `custom` 条目，
 * 不进模型历史、跨压缩保留，历史扫描直接读回 `SessionSummary.channel`。
 *
 * @module keel/channel
 */

export const CHANNEL_CUSTOM_TYPE = "keel/channel";
export const CHANNEL_MARKER_VERSION = 1;

const CONTROL_CHARACTERS = /[\x00-\x1f\x7f-\x9f]/;

/** 归一渠道 ID（小写字母数字下划线短横；非法/空返回 undefined）。 */
export function normalizeChannelName(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.trim().toLowerCase();
	if (!text || text.length > 64 || CONTROL_CHARACTERS.test(text)) return undefined;
	const clean = text.replace(/[^a-z0-9_-]/g, "");
	return clean || undefined;
}

export function parseChannelMarker(data: unknown): string | undefined {
	if (typeof data === "string") return normalizeChannelName(data);
	if (!data || typeof data !== "object") return undefined;
	return normalizeChannelName((data as { channel?: unknown }).channel);
}

/** 从转录条目里取最后一个 `keel/channel` 标记（append-only，最后一次写入者胜）。 */
export function channelOfEntries(entries: readonly unknown[] | undefined): string | undefined {
	if (!Array.isArray(entries)) return undefined;
	let channel: string | undefined;
	for (const item of entries) {
		if (!item || typeof item !== "object") continue;
		const entry = item as { type?: unknown; customType?: unknown; data?: unknown };
		if (entry.type !== "custom" || entry.customType !== CHANNEL_CUSTOM_TYPE) continue;
		const parsed = parseChannelMarker(entry.data);
		if (parsed) channel = parsed;
	}
	return channel;
}

interface RestorableConversation {
	meta: { channel?: string };
}

/** 打开会话时把渠道身份装回对话对象（转录里没有标记就不动）。 */
export function restoreChannel(
	conv: RestorableConversation | undefined,
	opened: { getEntries?(): readonly unknown[] } | undefined,
): string | undefined {
	if (!conv || !opened) return undefined;
	const channel = channelOfEntries(opened.getEntries?.());
	if (!channel) return undefined;
	conv.meta.channel = channel;
	return channel;
}

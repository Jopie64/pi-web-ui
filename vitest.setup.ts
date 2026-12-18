/**
 * vitest 全局 setup：给 web 侧测试补 chrome.i18n 假实现。
 * 测试就近放在被测模块旁边（`<module>.test.ts`），约定见 docs/project-outline.md §5。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const zhMessages: Record<string, { message: string; placeholders?: Record<string, { content: string }> }> = JSON.parse(
	readFileSync(
		join(process.cwd(), "plugins", "page-picker", "extension", "_locales", "zh_CN", "messages.json"),
		"utf8",
	),
);

function createFakeI18n() {
	return {
		getMessage: (key: string, subs?: string | string[]) => {
			const entry = zhMessages[key];
			if (!entry) return key;
			let msg = entry.message;
			if (subs !== undefined) {
				const arr = Array.isArray(subs) ? subs : [subs];
				arr.forEach((val, i) => {
					msg = msg.replaceAll(`$${i + 1}`, String(val));
				});
				if (entry.placeholders) {
					for (const [name, ph] of Object.entries(entry.placeholders)) {
						const content = ph.content;
						const idx = parseInt(content.replace("$", ""), 10) - 1;
						if (arr[idx] !== undefined) {
							msg = msg.replaceAll(`$${name}$`, String(arr[idx]));
						}
					}
				}
			}
			return msg;
		},
		getUILanguage: () => "zh-CN",
	};
}

const fakeI18n = createFakeI18n();
const g = globalThis as unknown as Record<string, unknown>;
if (typeof g.chrome === "undefined") {
	g.chrome = { i18n: fakeI18n };
} else {
	const c = g.chrome as Record<string, unknown>;
	if (!c.i18n) c.i18n = fakeI18n;
}

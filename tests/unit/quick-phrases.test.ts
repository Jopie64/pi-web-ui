import { describe, expect, it } from "vitest";
import { DEFAULT_CLIENT_SETTINGS } from "../../server/core/runtime/settings-schema.js";
import ru from "../../locales/ru.json";
import { QUICK_PHRASE_DEFAULT_KEYS, quickPhraseDefaults, resolveQuickPhrases } from "../../web/src/quick-phrases.js";
import { en, zh } from "../../web/src/i18n/catalog.js";

describe("QUICK_PHRASE_DEFAULT_KEYS", () => {
	it("默认短语只导出 i18n key，且数量在服务端允许范围内、无重复", () => {
		expect(QUICK_PHRASE_DEFAULT_KEYS.length).toBeGreaterThan(0);
		expect(QUICK_PHRASE_DEFAULT_KEYS.length).toBeLessThanOrEqual(30);
		expect(new Set(QUICK_PHRASE_DEFAULT_KEYS).size).toBe(QUICK_PHRASE_DEFAULT_KEYS.length);
		for (const key of QUICK_PHRASE_DEFAULT_KEYS) expect(zh[key], key).toBeTruthy();
		for (const key of QUICK_PHRASE_DEFAULT_KEYS) expect(en[key], key).toBeTruthy();
	});

	it("各内置语言解析出的文案非空、去空格且符合服务端归一化约束", () => {
		for (const dict of [zh, en]) {
			const list = quickPhraseDefaults((key) => dict[key]);
			expect(list).toHaveLength(QUICK_PHRASE_DEFAULT_KEYS.length);
			for (const p of list) {
				expect(p.trim()).toBe(p);
				expect(p.length).toBeGreaterThan(0);
				expect(p.length).toBeLessThanOrEqual(200);
			}
			expect(new Set(list).size).toBe(list.length);
		}
	});
});

describe("resolveQuickPhrases", () => {
	const defaults = { quickPhrases: DEFAULT_CLIENT_SETTINGS.quickPhrases, quickPhrasesSeeded: false };

	it("服务端内置列表随界面语言切换，不改写原始设置", () => {
		const strings: Record<string, string> = ru.strings;
		const original = [...defaults.quickPhrases];
		expect(resolveQuickPhrases(defaults, (key) => en[key])).toEqual(quickPhraseDefaults((key) => en[key]));
		const localized = resolveQuickPhrases(defaults, (key) => strings[key]);
		expect(localized[0]).toBe("Продолжай");
		expect(localized.every((phrase) => /[а-яё]/i.test(phrase))).toBe(true);
		expect(new Set(localized).size).toBe(original.length);
		expect(resolveQuickPhrases(defaults, (key) => zh[key])).toEqual(original);
		expect(defaults.quickPhrases).toEqual(original);
	});

	it("保留自定义、重排、已初始化及清空的列表", () => {
		for (const settings of [
			{ ...defaults, quickPhrases: ["custom", ...defaults.quickPhrases.slice(1)] },
			{ ...defaults, quickPhrases: [...defaults.quickPhrases].reverse() },
			{ ...defaults, quickPhrasesSeeded: true },
			{ quickPhrases: [], quickPhrasesSeeded: true },
		]) {
			expect(resolveQuickPhrases(settings, (key) => en[key])).toEqual(settings.quickPhrases);
		}
	});
});

import { describe, expect, it } from "vitest";
import manifest from "./manifest.json";
import { resolveInitialPrompt, whisperFullLang, whisperLang } from "./index.mjs";

type LangField = { key: string; default?: string; options?: (string | { value: string })[] };

const langField = (manifest.settings as LangField[]).find((f) => f.key === "lang");
const optionValues = (langField?.options ?? []).map((o) => (typeof o === "string" ? o : o.value));

describe("voice-input language coverage", () => {
	it("every selectable language maps to a Whisper language", () => {
		expect(optionValues.length).toBeGreaterThan(0);
		for (const value of optionValues) {
			expect(whisperLang(value), `whisperLang(${value})`).not.toBe("");
			expect(whisperFullLang(value), `whisperFullLang(${value})`).not.toBe("");
		}
	});

	it("keeps the default selectable and options unique", () => {
		expect(optionValues).toContain(langField?.default);
		expect(new Set(optionValues).size).toBe(optionValues.length);
	});

	it("covers Turkish", () => {
		expect(whisperLang("tr-TR")).toBe("tr");
		expect(whisperFullLang("tr-TR")).toBe("turkish");
	});

	it("provides an initial prompt for Russian", () => {
		expect(resolveInitialPrompt("ru-RU")).not.toBe("");
		expect(resolveInitialPrompt("ru-RU")).toBe(resolveInitialPrompt("ru"));
	});

	it("prefers a custom initial prompt", () => {
		expect(resolveInitialPrompt("ru-RU", { initialPrompt: " custom " })).toBe("custom");
	});
});

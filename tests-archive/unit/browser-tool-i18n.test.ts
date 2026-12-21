import { afterEach, describe, expect, it } from "vitest";
import ru from "../../locales/ru.json";
import { makeBrowserPageTool } from "../../server/browser-page-tool.js";
import { makeBrowserScriptTool } from "../../server/browser-script-tool.js";
import { makeBrowserDesignTool } from "../../server/browser-design-tool.js";
import { registerServerStrings, unregisterServerStrings } from "../../server/i18n.js";

describe("browser tool errors", () => {
	afterEach(() => unregisterServerStrings("ru"));

	it("uses the Russian pack for input errors and screenshot captions", async () => {
		registerServerStrings("ru", ru.serverStrings);
		const client = {
			lang: () => "ru",
			pageCall: async () => ({
				ok: true as const,
				result: { image: { dataUrl: "data:image/png;base64,QQ==", width: 800, height: 600 }, selector: "#main" },
			}),
		};
		for (const make of [makeBrowserPageTool, makeBrowserScriptTool, makeBrowserDesignTool]) {
			await expect((make(client) as any).execute("c", {}, undefined)).rejects.toThrow("Укажите");
		}
		const page = await (makeBrowserPageTool(client) as any).execute("c", { op: "screenshot" }, undefined);
		expect(page.content[0].text).toContain("Снимок текущей страницы (#main) — 800×600 пикс.");
		expect(page.content[0].text).toContain("не поддерживает изображения");
		const design = await (makeBrowserDesignTool(client) as any).execute(
			"c",
			{ action: "preview", kind: "newtab" },
			undefined,
		);
		expect(design.content[0].text).toContain("Предпросмотр новой вкладки");
		expect(design.content[0].text).toContain("800×600 пикс.");
	});

	it.each([
		[makeBrowserPageTool, { op: "read" }, 'op:"pages"'],
		[makeBrowserScriptTool, { action: "list" }, 'action:"list"'],
		[makeBrowserDesignTool, { action: "status" }, 'action:"status"'],
	] as const)("uses the current language and preserves the original error once (%#)", async (make, params, hint) => {
		const error = "原文 $& {action}\nline 2";
		let lang = "en";
		const tool = make({ lang: () => lang, pageCall: async () => ({ ok: false as const, error }) });
		const run = async () => {
			const result = await (tool as any).execute("c", params, undefined).catch((e: Error) => e.message);
			expect(typeof result).toBe("string");
			expect(result.split(error)).toHaveLength(2);
			expect(result).toContain(hint);
			return result.replace(error, "");
		};
		expect(await run()).toContain("failed");
		lang = "ru";
		expect(await run()).toContain("failed");
		registerServerStrings("ru", ru.serverStrings);
		const russian = await run();
		expect(russian).toContain("Ошибка");
		expect(russian).not.toMatch(/failed|下一步|Next|\{(?:tool|action|error)\}/);
		lang = "zh";
		const chinese = await run();
		expect(chinese).toContain("下一步");
		expect(chinese).not.toContain("failed");
	});
});

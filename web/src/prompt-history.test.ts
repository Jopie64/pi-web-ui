import { describe, expect, it } from "vitest";
import { appendHistory, normalizeHistory, type PromptHistoryEntry } from "./prompt-history";

describe("prompt-history", () => {
	it("normalizes legacy string entries and object entries with attachments", () => {
		const normalized = normalizeHistory([
			"  hello  ",
			"",
			{ text: "see image", attachments: [{ path: "", name: "a.png", attachmentHash: "abc123", imageData: "base64" }] },
			{ text: "", attachments: [{ path: "src/app.ts", name: "app.ts", mode: "reference" }] },
			{ text: "", attachments: [{ path: "", name: "inline-only.png", imageData: "base64" }] },
		]);
		expect(normalized).toEqual([
			{ text: "hello" },
			{
				text: "see image",
				attachments: [{ path: "", name: "a.png", attachmentHash: "abc123", key: undefined, mode: undefined }],
			},
			{
				text: "",
				attachments: [{ path: "src/app.ts", name: "app.ts", mode: "reference", isDir: undefined, key: undefined }],
			},
		]);
	});

	it("deduplicates only when both text and attachments match the last entry", () => {
		const base: PromptHistoryEntry[] = [
			{ text: "check this", attachments: [{ path: "", name: "a.png", attachmentHash: "h1" }] },
		];
		const same = appendHistory(base, {
			text: "check this",
			attachments: [{ path: "", name: "a.png", attachmentHash: "h1" }],
		});
		expect(same).toBe(base);

		const differentAtt = appendHistory(base, {
			text: "check this",
			attachments: [{ path: "", name: "b.png", attachmentHash: "h2" }],
		});
		expect(differentAtt).toHaveLength(2);
	});
});

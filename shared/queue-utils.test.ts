import { describe, expect, it } from "vitest";
import {
	createQueuedEntry,
	generateQueueId,
	reconcileQueuedEntries,
	removeFirstOccurrence,
	removeQueuedByIndexOrText,
	removeQueuedEntry,
	rollbackQueuedEntry,
	toQueuedPromptAttachments,
	toQueuedPromptTexts,
} from "./queue-utils.js";

describe("queue-utils", () => {
	it("removeFirstOccurrence 只删第一个，找不到时返回新副本", () => {
		expect(removeFirstOccurrence(["a", "b", "a"], "a")).toEqual(["b", "a"]);
		const list = ["a"];
		expect(removeFirstOccurrence(list, "z")).toEqual(["a"]);
		expect(removeFirstOccurrence(list, "z")).not.toBe(list);
	});

	it("removeQueuedByIndexOrText：索引命中就按索引，否则退回按文本", () => {
		const list = ["x", "y", "x"];
		expect(removeQueuedByIndexOrText(list, "x", 2)).toEqual(["x", "y"]);
		expect(removeQueuedByIndexOrText(list, "x", 1)).toEqual(["y", "x"]);
		expect(removeQueuedByIndexOrText(list, "y")).toEqual(["x", "x"]);
	});

	it("createQueuedEntry：缺省 id/时间，attachments 剥掉内联字节并留完整载荷", () => {
		const full = { type: "file", name: "a.ts", path: "/a.ts", fileData: "BASE64", imageData: "IMG" };
		const entry = createQueuedEntry("hi", { attachments: [full as never], clientId: "c1", createdAt: 5 });
		expect(entry.id).toMatch(/^q-/);
		expect(entry.clientId).toBe("c1");
		expect(entry.createdAt).toBe(5);
		expect(entry.attachments).toEqual([{ type: "file", name: "a.ts", path: "/a.ts" }]);
		expect(entry.payloadAttachments).toEqual([full]);
		expect(createQueuedEntry("x")).not.toHaveProperty("clientId");
	});

	it("空附件列表不产生字段", () => {
		expect(toQueuedPromptAttachments([])).toBeUndefined();
		expect(toQueuedPromptAttachments(undefined)).toBeUndefined();
	});

	it("removeQueuedEntry：按 id / 索引+文本 / 文本，找不到原样复制", () => {
		const list = [
			{ id: "1", text: "a" },
			{ id: "2", text: "b" },
			{ id: "3", text: "a" },
		];
		expect(removeQueuedEntry(list, { id: "2" })).toEqual([
			{ id: "1", text: "a" },
			{ id: "3", text: "a" },
		]);
		expect(removeQueuedEntry(list, { index: 1, text: "b" })).toHaveLength(2);
		expect(removeQueuedEntry(list, { text: "a" })).toEqual([
			{ id: "2", text: "b" },
			{ id: "3", text: "a" },
		]);
		expect(removeQueuedEntry(list, { id: "nope" })).toEqual(list);
	});

	it("rollbackQueuedEntry 删最后一条同文本", () => {
		const list = [
			{ id: "1", text: "a" },
			{ id: "2", text: "a" },
		];
		expect(rollbackQueuedEntry(list, "a")).toEqual([{ id: "1", text: "a" }]);
		expect(rollbackQueuedEntry(list, "z")).toEqual(list);
	});

	it("generateQueueId 唯一；toQueuedPromptTexts 只取文本", () => {
		expect(generateQueueId()).not.toBe(generateQueueId());
		expect(toQueuedPromptTexts([{ id: "1", text: "a" }])).toEqual(["a"]);
	});

	it("reconcileQueuedEntries：按新文本列表对齐，保留已有条目的附件与 id", () => {
		const list = [{ id: "keep", text: "a" }];
		expect(reconcileQueuedEntries(list, ["a", "b"]).map((e) => e.text)).toEqual(["a", "b"]);
		expect(reconcileQueuedEntries(list, ["a", "b"])[0]).toMatchObject({ id: "keep" });
		expect(reconcileQueuedEntries(list, [])).toEqual([]);
	});
});

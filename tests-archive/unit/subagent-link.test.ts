import { mkdtempSync, readFileSync as readFileSyncForTest, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	SUBAGENT_CHILD_CUSTOM_TYPE,
	SUBAGENT_LINK_CUSTOM_TYPE,
	SUBAGENT_UNLINK_CUSTOM_TYPE,
	appendSubagentCustomEntry,
	createSubagentChildRecord,
	createSubagentLink,
	createSubagentUnlinkRecord,
	parseSubagentChildRecord,
	parseSubagentLink,
	readSubagentLinkFromFile,
	restoreSubagentLink,
	sessionIdFromSessionFile,
	subagentLinkOfEntries,
} from "../../server/core/runtime/subagent-link.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempFile(lines: string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-subagent-link-"));
	dirs.push(dir);
	const file = join(dir, "2026-12-19T17-58-05-580Z_01a28f74-2e0c-7014-829b-310fbf861ad6.jsonl");
	writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
	return file;
}

describe("subagent-link", () => {
	it("sessionIdFromSessionFile 从 <ts>_<uuid>.jsonl 取 uuid", () => {
		expect(sessionIdFromSessionFile("C:/x/2026-12-19T17-58-05-580Z_01A28F74-2E0C-7014-829B-310FBF861AD6.jsonl")).toBe(
			"01a28f74-2e0c-7014-829b-310fbf861ad6",
		);
		expect(sessionIdFromSessionFile("not-uuid.jsonl")).toBeUndefined();
		expect(sessionIdFromSessionFile(undefined)).toBeUndefined();
	});

	it("link 往返 + 版本校验 + 缺父标识拒绝", () => {
		const link = createSubagentLink({ parentSessionId: "p-1", runId: "sa-1", depth: 2, createdAt: 5 });
		expect(parseSubagentLink(link)).toEqual(link);
		expect(parseSubagentLink({ ...link, version: 999 })).toBeUndefined();
		expect(parseSubagentLink({ version: 1, depth: 1, createdAt: 1 })).toBeUndefined();
		expect(parseSubagentLink(null)).toBeUndefined();
	});

	it("child 记录往返，removed 墓碑保留", () => {
		const rec = createSubagentChildRecord({ childSessionFile: "C:/x.jsonl", childSessionId: "u", removed: true });
		expect(parseSubagentChildRecord(rec)).toEqual(rec);
		expect(rec.removed).toBe(true);
		expect(parseSubagentChildRecord({ version: 1, createdAt: 1 })).toBeUndefined();
	});

	it("readSubagentLinkFromFile 读得到文件头与文件尾的 link（最后写入者胜）", () => {
		const head = JSON.stringify({
			type: "custom",
			customType: SUBAGENT_LINK_CUSTOM_TYPE,
			data: createSubagentLink({ parentSessionId: "parent-a", createdAt: 1 }),
		});
		const tail = JSON.stringify({
			type: "custom",
			customType: SUBAGENT_LINK_CUSTOM_TYPE,
			data: createSubagentLink({ parentSessionId: "parent-b", createdAt: 2 }),
		});
		const pad = JSON.stringify({ type: "message", message: { role: "assistant", content: "x".repeat(2000) } });
		const file = tempFile([head]);
		expect(readSubagentLinkFromFile(file)?.parentSessionId).toBe("parent-a");
		const fileWithTail = tempFile([JSON.stringify({ type: "session", id: "s" }), pad, tail]);
		expect(readSubagentLinkFromFile(fileWithTail)?.parentSessionId).toBe("parent-b");
	});

	it("readSubagentLinkFromFile 全文件扫描：落在大文件中段的 link 也读得到", () => {
		const mid = JSON.stringify({
			type: "custom",
			customType: SUBAGENT_LINK_CUSTOM_TYPE,
			data: createSubagentLink({ parentSessionId: "parent-mid", createdAt: 2 }),
		});
		const pad = (marker: string) =>
			JSON.stringify({ type: "message", marker, message: { role: "assistant", content: "x".repeat(200 * 1024) } });
		const file = tempFile([JSON.stringify({ type: "session", id: "s" }), pad("before"), mid, pad("after")]);
		expect(readSubagentLinkFromFile(file)?.parentSessionId).toBe("parent-mid");
	});

	it("unlink 墓碑后最后写入者胜：subagentLinkOfEntries / 文件读取都清空，后面再写 link 仍可恢复", () => {
		const linkData = createSubagentLink({ parentSessionId: "parent-1", createdAt: 1 });
		const linkEntry = { type: "custom", customType: SUBAGENT_LINK_CUSTOM_TYPE, data: linkData };
		const unlinkEntry = { type: "custom", customType: SUBAGENT_UNLINK_CUSTOM_TYPE, data: createSubagentUnlinkRecord() };
		expect(subagentLinkOfEntries([linkEntry, unlinkEntry])).toBeUndefined();
		expect(subagentLinkOfEntries([linkEntry, unlinkEntry, linkEntry])?.parentSessionId).toBe("parent-1");
		const file = tempFile([JSON.stringify({ type: "session", id: "s" }), JSON.stringify(linkEntry)]);
		expect(readSubagentLinkFromFile(file)?.parentSessionId).toBe("parent-1");
		appendSubagentCustomEntry(file, SUBAGENT_UNLINK_CUSTOM_TYPE, createSubagentUnlinkRecord({ detachedAt: 9 }));
		expect(readSubagentLinkFromFile(file)).toBeUndefined();
		appendSubagentCustomEntry(file, SUBAGENT_LINK_CUSTOM_TYPE, linkData);
		expect(readSubagentLinkFromFile(file)?.parentSessionId).toBe("parent-1");
	});

	it("appendSubagentCustomEntry 接在最后一条条目后并带 id/parentId/timestamp", () => {
		const file = tempFile([
			JSON.stringify({ type: "session", id: "s" }),
			JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "x".repeat(1200 * 1024) } }),
		]);
		const id = appendSubagentCustomEntry(
			file,
			SUBAGENT_UNLINK_CUSTOM_TYPE,
			createSubagentUnlinkRecord({ detachedAt: 9 }),
		);
		const lines = readFileSyncForTest(file, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>);
		const last = lines[lines.length - 1]!;
		expect(last.id).toBe(id);
		expect(last.parentId).toBe("m1");
		expect(typeof last.timestamp).toBe("string");
	});

	it("只认 customType 为 keel/subagent-link 的条目（child 登记不会被当成 link）", () => {
		const entries = [
			{
				type: "custom",
				customType: SUBAGENT_CHILD_CUSTOM_TYPE,
				data: createSubagentChildRecord({ childSessionId: "u" }),
			},
		];
		expect(subagentLinkOfEntries(entries)).toBeUndefined();
	});

	it("restoreSubagentLink 把 parentId / child 身份装回对话对象，已有 parentId 不动", () => {
		const data = createSubagentLink({ parentSessionId: "parent-1" });
		const opened = { getEntries: () => [{ type: "custom", customType: SUBAGENT_LINK_CUSTOM_TYPE, data }] };
		const conv = { meta: { kind: "user" as string, parentId: undefined as string | undefined } };
		restoreSubagentLink(conv, opened);
		expect(conv.meta.parentId).toBe("parent-1");
		expect(conv.meta.kind).toBe("child");
		const existing = { meta: { kind: "user", parentId: "already" } };
		restoreSubagentLink(existing, opened);
		expect(existing.meta.parentId).toBe("already");
		expect(existing.meta.kind).toBe("user");
	});
});

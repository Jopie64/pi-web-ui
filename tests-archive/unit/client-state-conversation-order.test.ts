import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClientStateStore } from "../../server/client-state";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("ClientStateStore conversationOrder persistence", () => {
	it("persists and merges conversation order monotonically across store reloads and strips ephemeral keys", () => {
		const dir = mkdtempSync(join(tmpdir(), "keel-conv-order-"));
		tempDirs.push(dir);
		const filePath = join(dir, "client-state.json");

		const store1 = new ClientStateStore(filePath);
		expect(store1.getConversationOrder()).toEqual({ version: 0, entries: [] });

		const saved = store1.mergeConversationOrder({
			version: 5,
			entries: [
				['["all","/proj"]:session:s1', 3],
				['["all","/proj"]:conversation:c1', 5],
				['["all","/proj"]:file:/proj/s2.jsonl', 5],
			],
		});
		expect(saved.version).toBe(5);
		expect(saved.entries).toEqual([
			['["all","/proj"]:session:s1', 3],
			['["all","/proj"]:file:/proj/s2.jsonl', 5],
		]);

		// Reload from disk to verify persistence
		const store2 = new ClientStateStore(filePath);
		expect(store2.getConversationOrder()).toEqual(saved);

		// Monotonic merge keeps higher values
		const merged = store2.mergeConversationOrder({
			version: 4,
			entries: [
				['["all","/proj"]:session:s1', 1],
				['["all","/proj"]:session:s3', 8],
			],
		});
		expect(merged.version).toBe(8);
		expect(merged.entries).toEqual([
			['["all","/proj"]:session:s1', 3],
			['["all","/proj"]:file:/proj/s2.jsonl', 5],
			['["all","/proj"]:session:s3', 8],
		]);
	});
});

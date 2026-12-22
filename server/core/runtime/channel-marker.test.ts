import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	CHANNEL_CUSTOM_TYPE,
	channelOfEntries,
	normalizeChannelName,
	parseChannelMarker,
	restoreChannel,
} from "./channel-marker.js";
import { scanSessionListInfo } from "./session-list-scan.js";

describe("keel/channel 渠道标记", () => {
	it("归一渠道 ID 并拒绝非法值", () => {
		expect(normalizeChannelName(" QQ ")).toBe("qq");
		expect(normalizeChannelName("WeChat-2")).toBe("wechat-2");
		expect(normalizeChannelName("")).toBeUndefined();
		expect(normalizeChannelName("../x")).toBe("x");
		expect(normalizeChannelName("a".repeat(65))).toBeUndefined();
	});

	it("从转录条目读最后一个渠道标记，重开时装回对话 meta", () => {
		const entries = [
			{ type: "custom", customType: CHANNEL_CUSTOM_TYPE, data: { channel: "wechat" } },
			{ type: "message", message: { role: "user", content: "hi" } },
			{ type: "custom", customType: CHANNEL_CUSTOM_TYPE, data: { channel: "qq" } },
		];
		expect(parseChannelMarker({ channel: "QQ" })).toBe("qq");
		expect(channelOfEntries(entries)).toBe("qq");
		const conv = { meta: {} as { channel?: string } };
		expect(restoreChannel(conv, { getEntries: () => entries })).toBe("qq");
		expect(conv.meta.channel).toBe("qq");
	});

	it("历史扫描读回渠道标记（含增量续扫）", async () => {
		const dir = await mkdtemp(join(tmpdir(), "keel-channel-"));
		const file = join(dir, "s.jsonl");
		const line = (obj: unknown) => `${JSON.stringify(obj)}\n`;
		await writeFile(
			file,
			[
				line({ type: "session", version: 3, id: "s", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/w" }),
				line({ type: "custom", customType: CHANNEL_CUSTOM_TYPE, data: { channel: "qq" }, id: "x1" }),
				line({
					type: "message",
					id: "m1",
					parentId: "x1",
					timestamp: "2026-01-01T00:00:01.000Z",
					message: { role: "user", content: [{ type: "text", text: "在吗" }] },
				}),
			].join(""),
		);
		const first = await scanSessionListInfo(file, 1);
		expect(first?.info?.channel).toBe("qq");
		await writeFile(
			file,
			[
				line({ type: "session", version: 3, id: "s", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/w" }),
				line({ type: "custom", customType: CHANNEL_CUSTOM_TYPE, data: { channel: "qq" }, id: "x1" }),
				line({
					type: "message",
					id: "m1",
					parentId: "x1",
					timestamp: "2026-01-01T00:00:01.000Z",
					message: { role: "user", content: [{ type: "text", text: "在吗" }] },
				}),
				line({
					type: "message",
					id: "m2",
					parentId: "m1",
					timestamp: "2026-01-01T00:00:02.000Z",
					message: { role: "assistant", content: [{ type: "text", text: "在" }] },
				}),
			].join(""),
			{ flag: "a" },
		);
		const second = await scanSessionListInfo(file, 2, first?.state);
		expect(second?.resumedFrom).toBeGreaterThan(0);
		expect(second?.info?.channel).toBe("qq");
	});
});

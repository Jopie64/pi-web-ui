import { describe, expect, it, vi } from "vitest";
import { createCoreSlashCommands } from "../../server/core-commands-adapter.js";
import { SlashCommandsService } from "../../server/slash-commands.js";
import type { ServerMessage } from "../../server/core/runtime/protocol.js";
import { resolveThinkingLevels, thinkingLevelLabelKey } from "../../web/src/thinking-levels.js";

function makeHost(levels: string[] | undefined) {
	const emitted: ServerMessage[] = [];
	const setThinking = vi.fn();
	const service = new SlashCommandsService({
		emit: (msg) => emitted.push(msg),
		cwd: () => "/work",
		newChat: async () => true,
		setModel: async () => {},
		setCwd: async () => {},
		setThinking,
		refreshSessions: async () => {},
		...(levels ? { getSupportedThinkingLevels: () => levels } : {}),
	});
	return { service, emitted, setThinking };
}

describe("宿主声明的思考档位（#1194）", () => {
	it("菜单/显示：有声明集时按宿主集展示并保留扩展档位，未声明时退回内置全量", () => {
		expect(resolveThinkingLevels(undefined)).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
		expect(resolveThinkingLevels([])).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
		expect(resolveThinkingLevels(["off", "max", "persistent", "persistent"])).toEqual(["off", "max", "persistent"]);
		expect(thinkingLevelLabelKey("persistent")).toBe("thinking.persistent");
		expect(thinkingLevelLabelKey("host-custom")).toBeUndefined();
	});

	it("斜杠命令：接受宿主声明的 persistent，并把它写进命令提示；宿主不声明时仍然拒绝", async () => {
		const withHost = makeHost(["off", "max", "persistent"]);
		await withHost.service.push();
		const frame = withHost.emitted.find((m) => m.type === "slash_commands");
		const thinking = frame && "commands" in frame ? frame.commands.find((c) => c.name === "thinking") : undefined;
		expect(thinking?.argumentHint).toBe("<off|max|persistent>");

		await withHost.service.exec("thinking", "persistent");
		expect(withHost.setThinking).toHaveBeenCalledWith("persistent");
		await withHost.service.exec("thinking", "PERSISTENT");
		expect(withHost.setThinking).toHaveBeenCalledTimes(2);

		const stock = makeHost(["off", "max"]);
		const errors: string[] = [];
		const stockService = new SlashCommandsService({
			emit: (msg) => {
				if (msg.type === "notice" && msg.level === "error") errors.push(msg.text);
			},
			cwd: () => "/work",
			newChat: async () => true,
			setModel: async () => {},
			setCwd: async () => {},
			setThinking: stock.setThinking,
			refreshSessions: async () => {},
			getSupportedThinkingLevels: () => ["off", "max"],
		});
		await stockService.exec("thinking", "persistent");
		expect(stock.setThinking).not.toHaveBeenCalled();
		expect(errors.at(-1)).toContain("off / max");
	});

	it("核心运行时斜杠适配器把 SDK 会话的可用档位透给 /thinking", async () => {
		const emitted: ServerMessage[] = [];
		const setThinking = vi.fn();
		const session = {
			getAvailableThinkingLevels: () => ["off", "max", "persistent"],
		};
		const slash = createCoreSlashCommands({
			emit: (msg) => emitted.push(msg),
			cwd: () => "/work",
			getSession: () => session,
		});
		await slash.push?.();
		const frame = emitted.find((m) => m.type === "slash_commands");
		const thinking = frame && "commands" in frame ? frame.commands.find((c) => c.name === "thinking") : undefined;
		expect(thinking?.argumentHint).toBe("<off|max|persistent>");

		await slash.exec?.("/thinking persistent", {
			clientId: "c1",
			newChat: async () => true,
			prompt: async () => {},
			setCwd: async () => {},
			setModel: async () => {},
			setThinking,
			refreshSessions: async () => {},
		});
		expect(setThinking).toHaveBeenCalledWith("persistent");
	});
});

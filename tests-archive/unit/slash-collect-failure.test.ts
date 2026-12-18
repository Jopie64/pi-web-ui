import { describe, expect, it, vi } from "vitest";
import { SlashCommandsService } from "../../server/slash-commands.js";

describe("斜杠命令收集失败不再静默（#1056）", () => {
	it("一段失败不牵连其它段，并发一条 warning（同组失败只报一次）", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const emitted: any[] = [];
		const svc = new SlashCommandsService({
			emit: (m: any) => emitted.push(m),
			getSkills: async () => {
				throw new Error("boom");
			},
			getExtraCommands: async () => [{ name: "x-extra", description: "d", source: "plugin" }],
		} as any);
		await svc.push();
		await svc.push();
		const list = emitted.find((m) => m.type === "slash_commands").commands;
		expect(list.some((c: any) => c.name === "x-extra")).toBe(true);
		const notices = emitted.filter((m) => m.type === "notice");
		expect(notices).toHaveLength(1);
		expect(notices[0].level).toBe("warning");
		expect(notices[0].text).toContain("boom");
	});
});

import { describe, expect, it, vi } from "vitest";
import { listSlashModels, reloadUniversalResources, type SessionResourcesHost } from "./session-resources.js";

describe("session-resources", () => {
	it("merges registry models and driver models without duplicates", async () => {
		const map = new Map<string, { id: string; name: string; provider?: string }>([
			["m1", { id: "m1", name: "Model 1", provider: "openai" }],
		]);
		const host: SessionResourcesHost = {
			agentDir: "/tmp/nonexistent-agent-dir",
			getCwd: () => "/tmp/nonexistent-cwd",
			getDriver: () =>
				({
					id: "codex",
					listModels: async () => [
						{ id: "m1", name: "Dup" },
						{ id: "m2", name: "Model 2" },
					],
				}) as any,
			modelsMap: () => map,
			setSkillsCache: vi.fn(),
			hasModelAdmin: () => true,
			listModels: vi.fn(async () => {}),
			pushSlashCommands: vi.fn(async () => {}),
		};

		const models = await listSlashModels(host);
		expect(models).toEqual([
			{ id: "m1", name: "Model 1", provider: "openai" },
			{ id: "m2", name: "Model 2", provider: "codex" },
		]);

		await reloadUniversalResources(host);
		expect(host.setSkillsCache).toHaveBeenCalledTimes(1);
		expect(host.listModels).toHaveBeenCalledTimes(1);
		expect(host.pushSlashCommands).toHaveBeenCalledTimes(1);
	});
});

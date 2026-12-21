/**
 * 会话资源发现（斜杠可用模型列表、磁盘 + 驱动技能收集与资源重载，从 `UniversalSession` 拆出）。
 */
import { discoverDiskSkills, type DiscoveredSkill } from "../skill-discovery.js";
import type { BaseAgentDriver } from "./driver-base.js";

export interface SessionResourcesHost {
	readonly agentDir: string;
	getCwd(): string;
	getDriver(): BaseAgentDriver;
	modelsMap(): Map<string, { id: string; name: string; provider?: string }>;
	setSkillsCache(skills: DiscoveredSkill[]): void;
	hasModelAdmin(): boolean;
	listModels(): Promise<void>;
	pushSlashCommands(): Promise<void>;
}

export async function listSlashModels(
	host: SessionResourcesHost,
): Promise<Array<{ id: string; name: string; provider?: string }>> {
	const out: Array<{ id: string; name: string; provider?: string }> = [];
	for (const m of host.modelsMap().values()) {
		if (!out.some((x) => x.id === m.id)) {
			out.push({ id: m.id, name: m.name, provider: m.provider });
		}
	}
	const driver = host.getDriver();
	if (driver.listModels) {
		try {
			const driverModels = await driver.listModels();
			for (const dm of driverModels) {
				if (!out.some((x) => x.id === dm.id)) {
					out.push({ id: dm.id, name: dm.name, provider: driver.id });
				}
			}
		} catch {}
	}
	return out;
}

export async function collectSessionSkills(
	host: SessionResourcesHost,
	cwd = host.getCwd(),
): Promise<DiscoveredSkill[]> {
	const disk = discoverDiskSkills({ cwd, agentDir: host.agentDir });
	const out = [...disk];
	const driver = host.getDriver();
	if (driver.getSkills) {
		try {
			const extra = await driver.getSkills();
			for (const es of extra) {
				if (!out.some((s) => s.name === es.name)) {
					out.push({
						name: es.name,
						description: es.description,
						filePath: es.filePath || "",
						dirPath: cwd,
					});
				}
			}
		} catch {}
	}
	host.setSkillsCache(out);
	return out;
}

export async function reloadUniversalResources(host: SessionResourcesHost): Promise<void> {
	await collectSessionSkills(host);
	if (host.hasModelAdmin()) {
		await host.listModels();
	}
	await host.pushSlashCommands();
}

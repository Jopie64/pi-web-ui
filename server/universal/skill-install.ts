/**
 * 技能文件安装 / 卸载：写到全局（agentDir/skills）或项目（cwd/.pi/skills），
 * 完成后重载会话资源并推送设置。
 *
 * 从 universal-session.ts 的巨型类里抽出（同一个文件目录下的协作对象）。
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SkillInstallHost {
	agentDir: () => string;
	cwd: () => string;
	emitNotice: (level: "info" | "warning" | "error", text: string, textEn: string) => void;
	reloadSessionResources: () => Promise<void>;
	pushSettings: () => void;
}

const scopeLabel = (scope: "global" | "project"): { zh: string; en: string } =>
	scope === "global" ? { zh: "全局", en: "global" } : { zh: "当前项目", en: "project" };

export async function installSkill(
	host: SkillInstallHost,
	name: string,
	scope: "global" | "project",
	content: string,
): Promise<void> {
	const cleanName = name.trim();
	if (!cleanName || !/^[a-zA-Z0-9_-]+$/.test(cleanName)) {
		host.emitNotice(
			"error",
			"技能名称非法，仅允许包含英文字母、数字、下划线及中划线",
			"Invalid skill name: only letters, numbers, underscores and hyphens are allowed",
		);
		return;
	}

	const baseDir = scope === "global" ? join(host.agentDir(), "skills") : join(host.cwd(), ".pi", "skills");
	const targetDir = join(baseDir, cleanName);
	const label = scopeLabel(scope);
	try {
		mkdirSync(targetDir, { recursive: true });
		writeFileSync(join(targetDir, "SKILL.md"), content.trim() + "\n", "utf8");

		await host.reloadSessionResources();
		host.pushSettings();
		host.emitNotice(
			"info",
			`技能「${cleanName}」已成功安装至${label.zh}`,
			`Skill "${cleanName}" installed successfully to ${label.en}`,
		);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		host.emitNotice("error", `安装技能失败：${msg}`, `Failed to install skill: ${msg}`);
	}
}

export async function uninstallSkill(host: SkillInstallHost, name: string, scope: "global" | "project"): Promise<void> {
	const cleanName = name.trim();
	const baseDir = scope === "global" ? join(host.agentDir(), "skills") : join(host.cwd(), ".pi", "skills");
	const targetDir = join(baseDir, cleanName);
	const singleFile = join(baseDir, `${cleanName}.md`);
	const label = scopeLabel(scope);
	try {
		let deleted = false;
		if (existsSync(targetDir)) {
			rmSync(targetDir, { recursive: true, force: true });
			deleted = true;
		}
		if (existsSync(singleFile)) {
			rmSync(singleFile, { force: true });
			deleted = true;
		}

		if (!deleted) {
			host.emitNotice(
				"warning",
				`未找到技能「${cleanName}」的安装文件`,
				`Skill "${cleanName}" installation file not found`,
			);
			return;
		}

		await host.reloadSessionResources();
		host.pushSettings();
		host.emitNotice(
			"info",
			`技能「${cleanName}」已从${label.zh}卸载`,
			`Skill "${cleanName}" uninstalled from ${label.en}`,
		);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		host.emitNotice("error", `卸载技能失败：${msg}`, `Failed to uninstall skill: ${msg}`);
	}
}

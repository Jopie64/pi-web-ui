import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverDiskSkills } from "./skill-discovery.js";

const dirLinkType = process.platform === "win32" ? "junction" : "dir";

const tempDirs: string[] = [];

function makeWorkspace(): string {
	const base = mkdtempSync(join(tmpdir(), "skill-discovery-"));
	tempDirs.push(base);
	return base;
}

function writeSkill(dir: string, name: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} 的描述\n---\n正文\n`);
}

function discover(base: string) {
	return discoverDiskSkills({ cwd: base, homeDir: base, includeHome: false, includeNpm: false, scanAncestors: false });
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("discoverDiskSkills", () => {
	it("发现普通技能目录", () => {
		const base = makeWorkspace();
		writeSkill(join(base, ".pi", "skills", "plain-skill"), "plain-skill");

		expect(discover(base).map((skill) => skill.name)).toEqual(["plain-skill"]);
	});

	it("跟随 junction / 符号链接技能目录", () => {
		const base = makeWorkspace();
		const target = join(base, "shared-skills", "linked-skill");
		writeSkill(target, "linked-skill");
		const skillsRoot = join(base, ".pi", "skills");
		mkdirSync(skillsRoot, { recursive: true });
		symlinkSync(target, join(skillsRoot, "linked-skill"), dirLinkType);

		const found = discover(base);

		expect(found.map((skill) => skill.name)).toEqual(["linked-skill"]);
		expect(found[0]?.filePath).toBe(join(skillsRoot, "linked-skill", "SKILL.md"));
	});

	it("跟随符号链接的 .md 技能文件", (context) => {
		const base = makeWorkspace();
		const sourceDir = join(base, "shared-skills");
		mkdirSync(sourceDir, { recursive: true });
		const target = join(sourceDir, "file-skill.md");
		writeFileSync(target, "---\nname: file-skill\ndescription: 文件链接技能\n---\n正文\n");
		const skillsRoot = join(base, ".pi", "skills");
		mkdirSync(skillsRoot, { recursive: true });
		try {
			symlinkSync(target, join(skillsRoot, "file-skill.md"), "file");
		} catch {
			// Windows 无开发者模式 / 权限时无法创建文件符号链接，跳过而不是失败。
			context.skip();
			return;
		}

		expect(discover(base).map((skill) => skill.name)).toEqual(["file-skill"]);
	});
});

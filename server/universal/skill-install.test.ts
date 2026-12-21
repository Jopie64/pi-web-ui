import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installSkill, uninstallSkill } from "./skill-install.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "keel-skill-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const host = {
		agentDir: () => join(dir, "agent"),
		cwd: () => join(dir, "project"),
		emitNotice: vi.fn(),
		reloadSessionResources: vi.fn(async () => {}),
		pushSettings: vi.fn(),
	};
	return { dir, host };
}

describe("skill-install", () => {
	it("安装技能：写入 SKILL.md 并重载会话资源", async () => {
		const { dir, host } = setup();
		await installSkill(host, "my-skill", "project", "  内容  ");
		expect(readFileSync(join(dir, "project", ".pi", "skills", "my-skill", "SKILL.md"), "utf8")).toBe("内容\n");
		expect(host.reloadSessionResources).toHaveBeenCalledTimes(1);
		expect(host.pushSettings).toHaveBeenCalledTimes(1);
	});

	it("非法名称：提示错误且不落盘", async () => {
		const { host } = setup();
		await installSkill(host, "../evil", "global", "x");
		expect(host.emitNotice).toHaveBeenCalledWith("error", expect.any(String), expect.any(String));
		expect(host.reloadSessionResources).not.toHaveBeenCalled();
	});

	it("卸载：目录与单文件都能删；不存在则给警告", async () => {
		const { dir, host } = setup();
		const base = join(dir, "agent", "skills");
		mkdirSync(join(base, "dir-skill"), { recursive: true });
		writeFileSync(join(base, "file-skill.md"), "x");

		await uninstallSkill(host, "dir-skill", "global");
		await uninstallSkill(host, "file-skill", "global");
		expect(host.reloadSessionResources).toHaveBeenCalledTimes(2);

		await uninstallSkill(host, "missing", "global");
		expect(host.emitNotice).toHaveBeenLastCalledWith("warning", expect.any(String), expect.any(String));
	});
});

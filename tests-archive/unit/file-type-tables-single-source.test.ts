/**
 * 文件类型表 / 工作区排除名单的单源守卫（docs/archive/single-source-remediation.md §四 P2、P3）。
 *
 * 两张表都是「同一份名单存在多份，漂移后行为不一致」：
 * - 图片 MIME：`attachments` 一张（含 svg）、`text-sniff` 一张（不含 svg）、pptx 媒体接口一张（裸扩展名）；
 * - 工作区排除：POSIX 全量 / Windows 精简 / watcher 只看两项 / 远程 `find -prune` 只看三项
 *   —— 于是本地把 `dist` 藏起来，watcher 还在为它发 `file_changed`，远程搜索又照样列出它。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { IGNORED_ENTRIES } from "../../server/files-service.js";
import { imageMimeOfExt, imageMimeOfName } from "../../server/text-sniff.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function source(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

describe("图片 MIME 表：单源", () => {
	it("带点 / 不带点 / 文件名都能归一（svg 不算图片输入）", () => {
		expect(imageMimeOfExt(".png")).toBe("image/png");
		expect(imageMimeOfName("png")).toBe("image/png");
		expect(imageMimeOfName("photo.JPEG")).toBe("image/jpeg");
		expect(imageMimeOfName("slide1.webp")).toBe("image/webp");
		expect(imageMimeOfName("vector.svg")).toBeNull();
		expect(imageMimeOfName("")).toBeNull();
	});

	it("附件读取与 pptx 媒体接口不再各维护一张表", () => {
		const attachments = source("server/attachments.ts");
		expect(attachments).toContain("imageMimeOfExt");
		expect(attachments, '别再把 ".png": "image/png" 写回附件模块').not.toMatch(/"?\.?png"?:\s*"image\/png"/);
		const index = source("server/index.ts");
		expect(index).toContain("imageMimeOfName");
		expect(index, "pptx 媒体接口别再自建 mimeMap").not.toContain("mimeMap");
	});
});

describe("工作区排除名单：单源", () => {
	it("名单里该有的都在（含 Windows 的 desktop.ini）", () => {
		for (const name of ["node_modules", ".git", "dist", ".next", "coverage", "__pycache__", ".pi-web", "desktop.ini"]) {
			expect(IGNORED_ENTRIES.has(name), `缺少 ${name}`).toBe(true);
		}
	});

	it("只剩一份名单：Windows / watcher / 远程搜索都从它派生", () => {
		const text = source("server/files-service.ts");
		expect(text).not.toContain("IGNORED_ENTRIES_WIN");
		expect(text, "watcher 也要用同一份名单").toContain("ignoredEntries().has(top)");
		expect(text, "远程 find 的 prune 参数由名单生成").toContain("ignorePruneArgs()");
		expect(text, "远程 find 不许再手写 -name 列表").not.toMatch(/-name node_modules -o -name \.git/);
	});

	it("远程 prune 用的是 shell 引号单源", () => {
		expect(source("server/files-service.ts")).toContain("shellQuotePosix");
	});
});

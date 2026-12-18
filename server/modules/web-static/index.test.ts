import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// getPkgRoot 在模块加载时就被调用，用 hoisted 桩把 web/dist 指到临时目录。
const hoisted = vi.hoisted(() => ({ root: "" }));
vi.mock("../../pkg-info.js", () => ({ getPkgRoot: () => hoisted.root, getAppVersion: () => "9.9.9" }));

describe("web-static", () => {
	let dir = "";
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "web-static-"));
		mkdirSync(join(dir, "web", "dist"), { recursive: true });
		hoisted.root = dir;
		vi.resetModules();
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("优先读 index.html 里的构建 meta", async () => {
		writeFileSync(
			join(dir, "web", "dist", "index.html"),
			'<meta name="pi-web-build-id" content="meta-123" /><script src="/assets/index-abc.js"></script>',
		);
		const { webBuildId } = await import("./index.js");
		expect(webBuildId()).toBe("meta-123");
	});

	it("没有 meta 时退回 assets 文件名里的 hash", async () => {
		writeFileSync(join(dir, "web", "dist", "index.html"), '<script src="./assets/index-Xy_9.js"></script>');
		const { webBuildId } = await import("./index.js");
		expect(webBuildId()).toBe("Xy_9");
	});

	it("两者都没有（或 index.html 不存在）时返回空串，并缓存结果", async () => {
		const { webBuildId } = await import("./index.js");
		expect(webBuildId()).toBe("");
		// 缓存后即使文件后来出现也不变（一次进程只认一个构建）。
		writeFileSync(join(dir, "web", "dist", "index.html"), '<meta name="pi-web-build-id" content="late" />');
		expect(webBuildId()).toBe("");
	});
});

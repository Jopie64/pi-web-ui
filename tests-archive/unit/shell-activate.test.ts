import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { hiddenConsoleArgs } from "../../shared/hide-console-windows.js";
import {
	detectFileManagerOpener,
	launchShell,
	openArgv,
	readFileManagerConfig,
	revealArgv,
	revealLaunch,
	writeFileManagerConfig,
} from "../../server/shell-activate.js";

/**
 * 出口三：系统外壳委派。
 *
 * 这一层的红线只有一条 —— **`windowsHide` 必须是 `false`**（#960：显式 `true` 会让 explorer 新建的
 * 文件夹窗口沿用 `SW_HIDE`，Windows 上「在资源管理器中显示 / 用默认应用打开」整个静默失效），
 * 以及它不能复用 `spawnChild` 的监护策略（无 `stop()`、不建进程组、不注入 `NO_COLOR`）。
 */

function fakeChild(): EventEmitter & { unref: () => void } {
	const child = new EventEmitter() as EventEmitter & { unref: () => void };
	child.unref = () => {};
	return child;
}

afterEach(() => {
	vi.useRealTimers();
});

describe("revealArgv / openArgv：平台 argv 单源", () => {
	it("Windows 目录用 /n,（展开），文件用 /select,（选中）", () => {
		expect(revealArgv("C:\\work\\src", true, "win32")).toEqual({
			cmd: "explorer.exe",
			args: ["/n,", "C:\\work\\src"],
			shell: "explorer",
		});
		expect(revealArgv("C:\\work\\src\\a.ts", false, "win32")).toEqual({
			cmd: "explorer.exe",
			args: ["/select,", "C:\\work\\src\\a.ts"],
			shell: "explorer",
		});
	});

	it("macOS 目录用 open，文件用 open -R", () => {
		expect(revealArgv("/w/src", true, "darwin")).toEqual({ cmd: "open", args: ["/w/src"], shell: "finder" });
		expect(revealArgv("/w/src/a.ts", false, "darwin")).toEqual({
			cmd: "open",
			args: ["-R", "/w/src/a.ts"],
			shell: "finder",
		});
	});

	it("其余 POSIX 用 xdg-open；文件没有「选中」语义，退化成打开所在目录", () => {
		expect(revealArgv("/w/src", true, "linux")).toEqual({ cmd: "xdg-open", args: ["/w/src"], shell: "xdg-open" });
		expect(revealArgv("/w/src/a.ts", false, "linux")).toEqual({
			cmd: "xdg-open",
			args: [dirname("/w/src/a.ts")],
			shell: "xdg-open",
		});
	});

	it("「用默认应用打开」三个平台都是「直接给路径」", () => {
		expect(openArgv("C:\\w\\a.pdf", "win32")).toEqual({
			cmd: "explorer.exe",
			args: ["C:\\w\\a.pdf"],
			shell: "explorer",
		});
		expect(openArgv("/w/a.pdf", "darwin")).toEqual({ cmd: "open", args: ["/w/a.pdf"], shell: "finder" });
		expect(openArgv("/w/a.pdf", "linux")).toEqual({ cmd: "xdg-open", args: ["/w/a.pdf"], shell: "xdg-open" });
	});
});

describe("launchShell：火并即忘的外壳委派", () => {
	it("固定 windowsHide: false + detached + stdio ignore，且不被监护策略污染", async () => {
		const calls: Array<{ cmd: string; args: readonly string[]; options: Record<string, unknown> }> = [];
		const spawnImpl = (cmd: string, args: readonly string[], options: Record<string, unknown>) => {
			calls.push({ cmd, args, options });
			const child = fakeChild();
			queueMicrotask(() => child.emit("spawn"));
			return child as never;
		};
		const result = await launchShell("explorer.exe", ["/n,", "C:\\w"], { spawnImpl: spawnImpl as never });

		expect(result).toEqual({ ok: true });
		expect(calls).toHaveLength(1);
		expect(calls[0]!.cmd).toBe("explorer.exe");
		expect(calls[0]!.options).toMatchObject({ detached: true, stdio: "ignore", windowsHide: false });
		// 不复用常驻子进程那套：不建进程组、不注入 NO_COLOR。
		expect(calls[0]!.options).not.toHaveProperty("env");
	});

	it("显式 false 会压过进程级「不弹黑窗」开关（否则 Windows 上照样静默失效）", () => {
		// 装过 hide-console-windows 的进程里，spawn 会被包成 `{ windowsHide: true, ...options }`。
		const patched = hiddenConsoleArgs("spawn", [
			"explorer.exe",
			["/n,", "C:\\w"],
			{ detached: true, stdio: "ignore", windowsHide: false },
		]);
		expect((patched[2] as { windowsHide: boolean }).windowsHide).toBe(false);
	});

	it("起不来（同步抛）返回原因而不是抛错", async () => {
		const spawnImpl = () => {
			throw new Error("ENOENT");
		};
		await expect(launchShell("nope", [], { spawnImpl: spawnImpl as never })).resolves.toEqual({
			ok: false,
			reason: "ENOENT",
		});
	});

	it("异步 error 事件同样转成失败原因", async () => {
		const spawnImpl = () => {
			const child = fakeChild();
			queueMicrotask(() => child.emit("error", new Error("EACCES")));
			return child as never;
		};
		await expect(launchShell("x", [], { spawnImpl: spawnImpl as never })).resolves.toEqual({
			ok: false,
			reason: "EACCES",
		});
	});

	it("既没 spawn 也没 error 时按超时算已交出去（外壳转发没有可观测回执）", async () => {
		vi.useFakeTimers();
		const pending = launchShell("explorer.exe", [], {
			spawnImpl: (() => fakeChild() as never) as never,
			timeoutMs: 50,
		});
		await vi.advanceTimersByTimeAsync(60);
		await expect(pending).resolves.toEqual({ ok: true });
	});
});

/**
 * Windows 上「谁来开」不该由我们点名：`explorer.exe /select,` 绕过用户装好的替代管理器
 * （Directory Opus 把默认动词登记在 `HKCR\Folder\shell`，且它登记的 `dopusrt.exe` 收裸路径不动手，
 * 真正能开窗的是同目录的 `dopus.exe`）。
 */
describe("替代文件管理器：注册表裁定 + 配置覆盖", () => {
	const tmp = mkdtempSync(join(tmpdir(), "pi-fm-"));
	const rtExe = join(tmp, "dopusrt.exe");
	const mainExe = join(tmp, "dopus.exe");
	writeFileSync(rtExe, "");
	writeFileSync(mainExe, "");
	const rtCommand = `"${rtExe}" /nodde /idlist,%I,%L`;

	afterAll(() => {
		rmSync(tmp, { recursive: true, force: true });
	});

	/** 假的注册表读取：只认 Folder\shell 的默认动词与它的 command。 */
	const doRegistry = async (key: string): Promise<string | null> => {
		if (key === "HKCR\\Folder\\shell") return "openindopus";
		if (key.toLowerCase() === "hkcr\\folder\\shell\\openindopus\\command") return rtCommand;
		return null;
	};

	it("照默认动词查 command，再把 dopusrt.exe 换成能收路径的 dopus.exe", async () => {
		// 主程序路径按 Windows 语义拼（CI 跑 Linux，`win32.join` 才是生产里那个结果）。
		const expected = win32.join(win32.dirname(rtExe), "dopus.exe");
		await expect(detectFileManagerOpener(doRegistry, () => true)).resolves.toEqual({
			command: expected,
			args: ["{path}"],
		});
	});

	it("没有替代管理器 / 认不出 exe 时返回 null（调用方回落资源管理器）", async () => {
		await expect(detectFileManagerOpener(async () => null)).resolves.toBeNull();
		await expect(
			detectFileManagerOpener(async (key) =>
				key === "HKCR\\Folder\\shell" ? "open" : '"C:\\Windows\\explorer.exe" "%1"',
			),
		).resolves.toBeNull();
		// 认得出是替代管理器但主程序不存在（换了安装位置）同样不猜。
		await expect(
			detectFileManagerOpener(async (key) =>
				key === "HKCR\\Folder\\shell" ? "openindopus" : '"D:\\nowhere\\dopusrt.exe" /idlist,%I,%L',
			),
		).resolves.toBeNull();
	});

	it("装了替代管理器：目录用它开，文件退化成打开父目录", async () => {
		const deps = {
			platform: "win32" as const,
			configured: () => null,
			detect: async () => ({ command: mainExe, args: ["{path}"] }),
		};
		await expect(revealLaunch("D:\\work\\proj", true, deps)).resolves.toEqual({
			cmd: mainExe,
			args: ["D:\\work\\proj"],
			shell: "file-manager",
			target: "D:\\work\\proj",
		});
		const file = await revealLaunch("D:\\work\\proj\\a.py", false, deps);
		expect(file.shell).toBe("file-manager");
		expect(file.args).toEqual(["D:\\work\\proj"]);
		expect(file.target).toBe("D:\\work\\proj");
	});

	it("`<dataDir>/file-manager.json` 优先于探测，占位符按位置替换", async () => {
		const launch = await revealLaunch("D:\\work\\a.py", false, {
			platform: "win32",
			configured: () => ({ command: "C:\\Tools\\xyplorer.exe", args: ["/select={path}", "/new"] }),
			detect: async () => ({ command: mainExe, args: ["{path}"] }),
		});
		expect(launch.cmd).toBe("C:\\Tools\\xyplorer.exe");
		// 自配命令拿到的是原始路径（不是父目录），占位符按位置替换。
		expect(launch.args).toEqual(["/select=D:\\work\\a.py", "/new"]);
		expect(launch.target).toBe("D:\\work\\a.py");
		expect(launch.shell).toBe("file-manager");
	});

	it("都没有配置也没有替代管理器：原样 explorer（行为不变）", async () => {
		await expect(
			revealLaunch("D:\\work\\a.py", false, { platform: "win32", configured: () => null, detect: async () => null }),
		).resolves.toEqual({ cmd: "explorer.exe", args: ["/select,", "D:\\work\\a.py"], shell: "explorer" });
		await expect(
			revealLaunch("D:\\work", true, { platform: "win32", configured: () => null, detect: async () => null }),
		).resolves.toEqual({ cmd: "explorer.exe", args: ["/n,", "D:\\work"], shell: "explorer" });
	});

	it("路径含空格 / 中文 / & 时原样作为单个 argv 传出去（不经 shell，不会被切）", async () => {
		const launch = await revealLaunch("E:\千岛测试生成\rush-temp\a & b", true, {
			platform: "win32",
			configured: () => null,
			detect: async () => ({ command: "D:\Directory Opus\dopus.exe", args: ["{path}"] }),
		});
		expect(launch.args).toEqual(["E:\千岛测试生成\rush-temp\a & b"]);
	});

	it("非 Windows 完全不受影响", async () => {
		await expect(revealLaunch("/w/src/a.ts", false, { platform: "darwin" })).resolves.toEqual({
			cmd: "open",
			args: ["-R", "/w/src/a.ts"],
			shell: "finder",
		});
	});
});

describe("文件管理器配置读写（<dataDir>/file-manager.json）", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-fm-cfg-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	it("写进去能读回来；null = 删掉，回到自动探测", () => {
		expect(readFileManagerConfig(dir)).toBeNull();
		writeFileManagerConfig({ command: "C:\\Tools\\fm.exe", args: ["/select={path}", "/new"] }, dir);
		expect(readFileManagerConfig(dir)).toEqual({ command: "C:\\Tools\\fm.exe", args: ["/select={path}", "/new"] });
		writeFileManagerConfig(null, dir);
		expect(readFileManagerConfig(dir)).toBeNull();
	});

	it("坏文件 / 空命令都当「没配」", () => {
		writeFileManagerConfig({ command: "   ", args: [] }, dir);
		expect(readFileManagerConfig(dir)).toBeNull();
		writeFileSync(join(dir, "file-manager.json"), "{ not json");
		expect(readFileManagerConfig(dir)).toBeNull();
	});
});

/**
 * 常驻子进程单源：**一次 spawn + 统一 options + 一个 `stop()` 收整棵树**。
 *
 * 与 `run-process.ts` 的分工（判据是「有限、非交互、文本输出」）：
 * - **有限命令**（`--version` 探测、npm 安装、git、swiftc 编译…）→ `runProcess`：它替你等 `close`、
 *   收 stdout/stderr、超时杀树、把结果 resolve 回来。
 * - **常驻 / 交互式子进程**（LSP、MCP server、引擎 CLI、bash job、采集与编码、命名管道 supervisor、
 *   二进制 PNG 协议…）→ `spawnChild`：生命周期由调用方管，输出由调用方自己接（可能是二进制），
 *   但**进程选项与收场方式不再各写一遍**。
 *
 * 在这之前，这十来处各写了一遍 `spawn(…, { windowsHide: true, detached: !isWin, stdio: [...] })`
 * 加上各自的 `child.kill()` / `taskkill` / `killPidTree` 收场逻辑 —— 谁漏一条就出 Windows 特有 bug
 * （弹控制台窗口、漏杀孙进程、孤儿进程占端口）。
 *
 * **不在这里的一类**：把路径交给系统外壳（资源管理器 / 访达 / 默认应用）是**委派**，不是监护 ——
 * 它火并即忘、永不收回，且必须 `windowsHide: false`（否则 explorer 建的窗口会沿用 SW_HIDE，用户侧
 * 就是「点了没反应」）。那一类走 `server/shell-activate.ts` 的 `launchShell`，见 #960。
 *
 * 约定：
 * - **总是 `windowsHide: true`**（桌面壳与 sidecar 没有控制台，见 `hide-console-windows.ts`）。
 * - **POSIX 默认建进程组**（`detached: true`），`stop()` 才能一次带走整棵树；Windows 用 `taskkill /T /F`。
 * - **`stop()` 是唯一的收场方式**：先给 grace 让它自己退，再杀树，最后确认 pid 真的消失。
 * - **命令翻译在出口内部做**：调用方只给 `cmd/args`。Windows 的 `.cmd` shim → `node <entry>`、
 *   `cmd /d /s /c` 预引号化、`windowsVerbatimArguments` 全由 `command-spawn` 算好，
 *   计划（`SpawnedChild.spec`）只回传给调用方看日志/报错 —— 调用方拿不到那个旗也传不对（issue #1115）。
 */
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams, type StdioOptions } from "node:child_process";
import { sleep } from "./async-utils.js";
import {
	launchSpawnOptions,
	tryResolveCommand,
	type CommandLaunch,
	type CommandSpawnOptions,
} from "../shared/command-spawn.js";
import { killPidTree, pidAlive } from "./process-utils.js";

export interface SpawnChildOptions {
	cmd: string;
	args?: readonly string[];
	cwd?: string;
	/** 合并进 `process.env` 的额外变量（同名覆盖）。 */
	env?: NodeJS.ProcessEnv;
	/** 替换 `process.env` 作为基底；不给则用 `process.env`。 */
	inheritEnv?: NodeJS.ProcessEnv;
	/** 默认 `["pipe","pipe","pipe"]`（调用方自己接流）。 */
	stdio?: StdioOptions;
	/** true 时不注入 `NO_COLOR=1`（默认注入）。 */
	keepColor?: boolean;
	/** true：不建 POSIX 进程组（子进程会再 spawn 且不想被一起带走时才用）。 */
	noProcessGroup?: boolean;
	/**
	 * 显式覆盖 detached：给了就两平台都照此设置。
	 * 「火并即忘、必须活过本进程」的场景（打开文件管理器）在 Windows 上也要 detached，
	 * 默认的「只在 POSIX 建组」不满足这一点。
	 */
	detached?: boolean;
	/**
	 * 命令翻译的额外注入点。`env` / `cwd` **不在**这里：解析与启动必须用同一套。
	 * Windows 的 `.cmd` / `.bat` 包装器不需要任何旗 —— 出口自己会还原成 `node <entry>`
	 * 或预引号化的 `cmd /d /s /c`（issue #1115：这个旗曾经叫 `windowsShell`，带空格路径必挂）。
	 */
	resolve?: Omit<CommandSpawnOptions, "env" | "cwd">;
}

export interface StopOptions {
	/** 先 `SIGTERM` 让它自己退的宽限（0 = 直接杀树）。 */
	graceMs?: number;
	/** 杀树后等 pid 消失的上限，默认 2000ms。 */
	timeoutMs?: number;
}

export interface SpawnedChild {
	child: ChildProcess;
	/** 实际起的进程计划（日志 / 报错用）。`resolutionError` 非空时 `child` 只是原样转交的命令。 */
	spec: CommandLaunch;
	/** 杀整棵树并确认退出；返回 pid 是否真的消失（false = 没停下来，调用方应视为「停止未确认」）。 */
	stop(options?: StopOptions): Promise<boolean>;
}

/**
 * 需要 stdin/stdout/stderr 一定非空的场景（大多数常驻子进程）用这个：
 * stdio 固定为三根 pipe，类型上也给出 `ChildProcessWithoutNullStreams`，省得调用方到处 `!`。
 */
export function spawnChildPiped(options: Omit<SpawnChildOptions, "stdio">): {
	child: ChildProcessWithoutNullStreams;
	stop: SpawnedChild["stop"];
	spec: CommandLaunch;
} {
	const spawned = spawnChild({ ...options, stdio: ["pipe", "pipe", "pipe"] });
	return { child: spawned.child as ChildProcessWithoutNullStreams, stop: spawned.stop, spec: spawned.spec };
}

/** 起一个常驻子进程；调用方负责接流，收场一律走返回的 `stop()`。 */
export function spawnChild(options: SpawnChildOptions): SpawnedChild {
	const env: NodeJS.ProcessEnv = {
		...(options.inheritEnv ?? process.env),
		...(options.keepColor ? {} : { NO_COLOR: "1" }),
		...options.env,
	};
	// 解析用的就是这份 env / cwd：mcp.json 的 env 能改写 PATH，解析与启动必须看同一套。
	const spec = tryResolveCommand(options.cmd, options.args ?? [], {
		...options.resolve,
		env,
		cwd: options.cwd,
	});
	const child = spawn(spec.file, spec.args, {
		...(options.cwd ? { cwd: options.cwd } : {}),
		env,
		stdio: options.stdio ?? ["pipe", "pipe", "pipe"],
		windowsHide: true,
		// 默认：POSIX 建进程组（killPidTree 才有 -pgid 可杀），Windows 靠 taskkill /T；
		// 显式 detached 优先（火并即忘的调用方要用）。
		detached: options.detached ?? (options.noProcessGroup !== true && process.platform !== "win32"),
		...launchSpawnOptions(spec),
	});

	const stop = async ({ graceMs = 0, timeoutMs = 2000 }: StopOptions = {}): Promise<boolean> => {
		const pid = child.pid;
		if (typeof pid !== "number" || pid <= 1) return !pidAlive(pid ?? 0);
		if (graceMs > 0 && child.exitCode === null && child.signalCode === null) {
			try {
				child.kill("SIGTERM");
			} catch {}
			const deadline = Date.now() + graceMs;
			while (Date.now() < deadline && pidAlive(pid)) await sleep(50);
		}
		if (pidAlive(pid)) await killPidTree(pid).catch(() => {});
		const deadline = Date.now() + Math.max(0, timeoutMs);
		while (Date.now() < deadline && pidAlive(pid)) await sleep(50);
		return !pidAlive(pid);
	};

	return { child, stop, spec };
}

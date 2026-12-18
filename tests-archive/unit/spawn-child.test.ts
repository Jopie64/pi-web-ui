import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { spawnChild, spawnChildPiped } from "../../server/spawn-child.js";
import { pidAlive } from "../../server/process-utils.js";

const NODE = process.execPath;

/** npm cmd-shim 骨架（npm 11 给 npx 生成的 npx.cmd，入口分隔符留成 `/` 以便任意平台比对）。 */
function npmShim(entry: string): string {
	return [
		"@ECHO off",
		"GOTO start",
		":find_dp0",
		"SET dp0=%~dp0",
		"EXIT /b",
		":start",
		"SETLOCAL",
		"CALL :find_dp0",
		"",
		'IF EXIST "%dp0%\\node.exe" (',
		'  SET "_prog=%dp0%\\node.exe"',
		") ELSE (",
		"  SET _prog=node",
		")",
		"",
		`endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${entry}" %*`,
		"",
	].join("\r\n");
}

function collect(child: { stdout: NodeJS.ReadableStream | null }) {
	const lines: string[] = [];
	child.stdout?.on("data", (chunk: Buffer) => lines.push(chunk.toString()));
	return lines;
}

describe("spawnChild：常驻子进程单源", () => {
	it("起得来、能读流、退出后 pid 释放", async () => {
		const { child } = spawnChild({ cmd: NODE, args: ["-e", "console.log('hi')"] });
		const out = collect(child);
		await new Promise<void>((done) => child.once("close", () => done()));
		expect(out.join("")).toContain("hi");
		expect(pidAlive(child.pid!)).toBe(false);
	});

	it("stop() 杀掉整棵树并返回 true（长驻进程不会留在后台）", async () => {
		const { child, stop } = spawnChild({ cmd: NODE, args: ["-e", "setTimeout(() => {}, 60000)"] });
		await new Promise((done) => setTimeout(done, 150));
		expect(pidAlive(child.pid!)).toBe(true);
		expect(await stop({ timeoutMs: 5000 })).toBe(true);
		expect(pidAlive(child.pid!)).toBe(false);
	});

	it("stop({ graceMs }) 先给 SIGTERM 让进程自己退", async () => {
		const { child, stop } = spawnChild({
			cmd: NODE,
			args: ["-e", "process.on('SIGTERM', () => process.exit(0)); setTimeout(() => {}, 60000)"],
		});
		await new Promise((done) => setTimeout(done, 150));
		expect(await stop({ graceMs: 2000, timeoutMs: 5000 })).toBe(true);
	});

	it("注入 NO_COLOR（可关）并合并额外环境变量", async () => {
		const script =
			"process.stdout.write(JSON.stringify({c: process.env.NO_COLOR ?? null, x: process.env.PWU_X ?? null}))";
		const withDefaults = spawnChild({ cmd: NODE, args: ["-e", script], env: { PWU_X: "1" } });
		const out = collect(withDefaults.child);
		await new Promise<void>((done) => withDefaults.child.once("close", () => done()));
		expect(JSON.parse(out.join(""))).toEqual({ c: "1", x: "1" });

		// 同 run-process：keepColor 只表示「我们不注入」，环境里已有的 NO_COLOR 会照常继承
		// （ci:local 经 safe-exec 跑时会带 NO_COLOR=1）。断言前清掉，别把外部变量算进被测行为。
		const ambient = process.env.NO_COLOR;
		delete process.env.NO_COLOR;
		try {
			const keepColor = spawnChild({ cmd: NODE, args: ["-e", script], keepColor: true });
			const out2 = collect(keepColor.child);
			await new Promise<void>((done) => keepColor.child.once("close", () => done()));
			expect(JSON.parse(out2.join("")).c).toBe(null);
		} finally {
			if (ambient !== undefined) process.env.NO_COLOR = ambient;
		}
	});

	it("inheritEnv 替换基底（隔离环境，不继承父进程变量）", async () => {
		const marker = "PWU_INHERIT_MARKER";
		process.env[marker] = "leaked";
		try {
			const { child } = spawnChild({
				cmd: NODE,
				args: ["-e", `process.stdout.write(String(process.env.${marker} ?? "absent"))`],
				inheritEnv: { PATH: process.env.PATH },
				keepColor: true,
			});
			const out = collect(child);
			await new Promise<void>((done) => child.once("close", () => done()));
			expect(out.join("")).toBe("absent");
		} finally {
			delete process.env[marker];
		}
	});

	// issue #1115：出口自己翻译 .cmd —— 可解析的 shim 直启 node（不经 cmd），
	// 解析不出来的（用户自写批处理 / Node 发行包形态）才走预引号化的 cmd 兜底。
	it.runIf(process.platform === "win32")("可解析的 .cmd shim → 还原成 node 入口直启，plan 不带 cmdLine", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi spawn shim "));
		try {
			writeFileSync(join(dir, "argv.mjs"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
			writeFileSync(join(dir, "npx.cmd"), npmShim("argv.mjs"));
			const { child, spec } = spawnChildPiped({ cmd: join(dir, "npx.cmd"), args: ["with space"] });
			const out = collect(child);
			await new Promise<void>((done) => child.once("close", () => done()));
			expect(out.join("").trim()).toBe('["with space"]');
			expect(spec.file).toBe(NODE);
			expect(spec.cmdLine).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.runIf(process.platform === "win32")(
		"解析不出来的 .bat（含空格路径/参数）→ cmd 兜底且必须 verbatim（issue #1115）",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "pi spawn bat "));
			try {
				writeFileSync(join(dir, "argv.mjs"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
				const bat = join(dir, "run me.bat");
				writeFileSync(bat, `@echo off\r\n"${NODE}" "%~dp0argv.mjs" %*\r\n`);
				const { child, spec } = spawnChildPiped({ cmd: bat, args: ["C:\\a b\\c d.json"] });
				const out = collect(child);
				await new Promise<void>((done) => child.once("close", () => done()));
				expect(out.join("").trim()).toBe('["C:\\\\a b\\\\c d.json"]'.replace("\\\\\\\\", "\\\\"));
				expect(spec.cmdLine).toBe(true);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);
});

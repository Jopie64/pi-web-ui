import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	acquireKernelLock,
	classifyProcError,
	formatLockDenied,
	kernelLockPath,
	linuxIdentityVerdict,
	probeKernelProcess,
	readKernelLock,
	releaseKernelLock,
	STALE_AFTER_MS,
} from "./instance-lock.js";

const NOW = 1_700_000_000_000;
const UPTIME_SECONDS = 1_000;

let dataDir = "";
let procRoot = "";

beforeEach(() => {
	dataDir = mkdtempSync(join(tmpdir(), "pi-kernel-lock-"));
	procRoot = mkdtempSync(join(tmpdir(), "pi-proc-"));
});

afterEach(() => {
	rmSync(dataDir, { recursive: true, force: true });
	rmSync(procRoot, { recursive: true, force: true });
});

function writeLock(payload: unknown): void {
	mkdirSync(dataDir, { recursive: true });
	writeFileSync(kernelLockPath(dataDir), typeof payload === "string" ? payload : JSON.stringify(payload));
}

/** 造一个 `/proc/<pid>/stat`；rest 固定 20 个字段，最后一个是 starttime。 */
function writeStat(pid: number, startTicks: number, comm = "node"): void {
	mkdirSync(join(procRoot, String(pid)), { recursive: true });
	const rest = [
		"S",
		"1",
		"2",
		"3",
		"4",
		"5",
		"6",
		"7",
		"8",
		"9",
		"10",
		"11",
		"12",
		"13",
		"14",
		"15",
		"16",
		"17",
		"18",
		String(startTicks),
	];
	writeFileSync(join(procRoot, String(pid), "stat"), `1234 (${comm}) ${rest.join(" ")}\n`);
}

function writeUptime(seconds: number): void {
	writeFileSync(join(procRoot, "uptime"), `${seconds}.00 2000.00\n`);
}

/** 进程在 `uptime` 之上启动了 `offsetMs` 毫秒时对应的 starttime ticks。 */
function ticksFor(offsetMs: number): number {
	return (UPTIME_SECONDS * 1000 + offsetMs) / 10;
}

describe("acquireKernelLock", () => {
	it("空目录 → held，并把 pid/port/版本写进锁文件", () => {
		const result = acquireKernelLock({ dataDir, pid: 4242, port: 8787, version: "0.121.3", cwd: "D:/w" });
		expect(result.state).toBe("held");
		expect(readKernelLock(dataDir)).toMatchObject({ pid: 4242, port: 8787, version: "0.121.3", cwd: "D:/w" });
	});

	it("活着的持有者 → denied，并回带持有者信息（不抢）", () => {
		acquireKernelLock({ dataDir, pid: 111, port: 8787, version: "1.0.0" });
		const second = acquireKernelLock({ dataDir, pid: 222, isAlive: () => true });
		expect(second.state).toBe("denied");
		if (second.state !== "denied") throw new Error("expected denied");
		expect(second.holder?.pid).toBe(111);
		// 原锁不被覆盖
		expect(readKernelLock(dataDir)?.pid).toBe(111);
	});

	it("持有者进程已死 → 接管（陈旧锁不留死锁）", () => {
		writeLock({ pid: 999_999, port: 8787, version: "0.1.0", cwd: "", startedAt: Date.now() });
		const result = acquireKernelLock({ dataDir, pid: 333, isAlive: () => false });
		expect(result.state).toBe("held");
		expect(readKernelLock(dataDir)?.pid).toBe(333);
	});

	it("锁文件是坏 JSON → 当陈旧残留接管", () => {
		writeLock("not-json{");
		expect(acquireKernelLock({ dataDir, pid: 444, isAlive: () => true }).state).toBe("held");
		expect(readKernelLock(dataDir)?.pid).toBe(444);
	});

	it("超过 STALE_AFTER_MS 的记录一律按陈旧处理（防 pid 被系统回收后误判）", () => {
		const startedAt = Date.now() - STALE_AFTER_MS - 1_000;
		writeLock({ pid: 555, port: null, version: "", cwd: "", startedAt });
		expect(acquireKernelLock({ dataDir, pid: 666, isAlive: () => true }).state).toBe("held");
		expect(readKernelLock(dataDir)?.pid).toBe(666);
	});

	it("KEEL_ALLOW_MULTI_INSTANCE=1 → disabled，不写锁", () => {
		const result = acquireKernelLock({ dataDir, pid: 777, env: { KEEL_ALLOW_MULTI_INSTANCE: "1" } });
		expect(result.state).toBe("disabled");
		expect(existsSync(kernelLockPath(dataDir))).toBe(false);
	});

	it("默认探活：本进程自己一定活着（回归：EPERM/ESRCH 判定）", () => {
		// 先让"另一个 pid"占位，再用真实探活验证：自己的 pid 一定判为 alive
		writeLock({ pid: process.pid, port: null, version: "", cwd: "", startedAt: Date.now() });
		expect(acquireKernelLock({ dataDir, pid: 888 }).state).toBe("denied");
	});
});

describe("acquireKernelLock · 身份探针", () => {
	it.skipIf(process.platform === "win32")("身份探针 other → 可接手（pid 已被复用）", () => {
		expect(acquireKernelLock({ dataDir, pid: process.pid, now: 1_000_000 }).state).toBe("held");
		const second = acquireKernelLock({ dataDir, pid: 999_998, now: 2_000_000, identityProbe: () => "other" });
		expect(second.state).toBe("held");
		expect(readKernelLock(dataDir)?.pid).toBe(999_998);
	});

	it("身份探针 unknown → 保守保留锁", () => {
		expect(acquireKernelLock({ dataDir, pid: process.pid, now: 1_000_000 }).state).toBe("held");
		expect(acquireKernelLock({ dataDir, pid: 999_997, now: 2_000_000, identityProbe: () => "unknown" }).state).toBe(
			"denied",
		);
	});

	it("身份探针 self → 保留锁", () => {
		expect(acquireKernelLock({ dataDir, pid: process.pid, now: 1_000_000 }).state).toBe("held");
		expect(acquireKernelLock({ dataDir, pid: 999_996, now: 2_000_000, identityProbe: () => "self" }).state).toBe(
			"denied",
		);
	});

	it.skipIf(process.platform === "win32")("探针拿到的是持有者的 pid 与 startedAt", () => {
		expect(acquireKernelLock({ dataDir, pid: process.pid, now: 7_000 }).state).toBe("held");
		let seen: [number, number] | null = null;
		acquireKernelLock({
			dataDir,
			pid: 999_995,
			now: 8_000,
			identityProbe: (pid, startedAt) => {
				seen = [pid, startedAt];
				return "unknown";
			},
		});
		expect(seen).toEqual([process.pid, 7_000]);
	});
});

describe("linuxIdentityVerdict", () => {
	it("同一进程（启动早于锁）→ self", () => {
		writeUptime(UPTIME_SECONDS);
		writeStat(42, ticksFor(-5_000));
		expect(linuxIdentityVerdict(42, NOW - 10_000, procRoot, NOW)).toBe("self");
	});

	it("pid 被复用（启动明显晚于锁）→ other", () => {
		writeUptime(UPTIME_SECONDS);
		writeStat(42, ticksFor(120_000));
		expect(linuxIdentityVerdict(42, NOW - 10_000, procRoot, NOW)).toBe("other");
	});

	it("启动时刻在容差内 → self", () => {
		writeUptime(UPTIME_SECONDS);
		writeStat(42, ticksFor(30_000));
		expect(linuxIdentityVerdict(42, NOW - 10_000, procRoot, NOW)).toBe("self");
	});

	it("pid 不存在 → other", () => {
		writeUptime(UPTIME_SECONDS);
		expect(linuxIdentityVerdict(43, NOW - 10_000, procRoot, NOW)).toBe("other");
	});

	it("锁写入早于本次开机（且 stat 不可读）→ other", () => {
		writeUptime(UPTIME_SECONDS);
		mkdirSync(join(procRoot, "44", "stat"), { recursive: true });
		expect(linuxIdentityVerdict(44, NOW - 2_000_000, procRoot, NOW)).toBe("other");
	});

	it("stat 不可读且没有开机时间兜底 → unknown", () => {
		writeUptime(UPTIME_SECONDS);
		mkdirSync(join(procRoot, "44", "stat"), { recursive: true });
		expect(linuxIdentityVerdict(44, NOW - 10_000, procRoot, NOW)).toBe("unknown");
	});

	it("没有 /proc/uptime → unknown", () => {
		writeStat(42, 100);
		expect(linuxIdentityVerdict(42, NOW - 10_000, procRoot, NOW)).toBe("unknown");
	});

	it("脏 stat（没有 comm 括号）→ unknown", () => {
		writeUptime(UPTIME_SECONDS);
		mkdirSync(join(procRoot, "42"), { recursive: true });
		writeFileSync(join(procRoot, "42", "stat"), "garbage\n");
		expect(linuxIdentityVerdict(42, NOW - 10_000, procRoot, NOW)).toBe("unknown");
	});

	it("comm 里带空格和括号也能解析", () => {
		writeUptime(UPTIME_SECONDS);
		writeStat(42, ticksFor(-5_000), "a b) c");
		expect(linuxIdentityVerdict(42, NOW - 10_000, procRoot, NOW)).toBe("self");
	});

	it("旧版本锁（startedAt=0）遇到可读进程 → self（保守）", () => {
		writeUptime(UPTIME_SECONDS);
		writeStat(42, ticksFor(-5_000));
		expect(linuxIdentityVerdict(42, 0, procRoot, NOW)).toBe("self");
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("EACCES → unknown（存在但读不到，不抢）", () => {
		writeUptime(UPTIME_SECONDS);
		writeStat(42, ticksFor(-5_000));
		chmodSync(join(procRoot, "42", "stat"), 0o000);
		expect(linuxIdentityVerdict(42, NOW - 10_000, procRoot, NOW)).toBe("unknown");
	});
});

describe("classifyProcError", () => {
	it("ENOENT → gone", () => {
		expect(classifyProcError("ENOENT")).toBe("gone");
	});

	it("EACCES / EPERM → denied", () => {
		expect(classifyProcError("EACCES")).toBe("denied");
		expect(classifyProcError("EPERM")).toBe("denied");
	});

	it("其它错误 → unknown", () => {
		expect(classifyProcError("EISDIR")).toBe("unknown");
		expect(classifyProcError(undefined)).toBe("unknown");
	});
});

describe("probeKernelProcess", () => {
	it("非法 pid → other", () => {
		expect(probeKernelProcess(0)).toBe("other");
		expect(probeKernelProcess(-1)).toBe("other");
		expect(probeKernelProcess(1.5)).toBe("other");
	});

	it("有效 pid：Linux/Android 用 /proc 判定，其它平台 unknown", () => {
		const verdict = probeKernelProcess(process.pid, Date.now());
		if (process.platform === "linux" || process.platform === "android") expect(verdict).toBe("self");
		else expect(verdict).toBe("unknown");
	});
});

describe("releaseKernelLock", () => {
	it("只删自己写的那份", () => {
		acquireKernelLock({ dataDir, pid: 1000 });
		releaseKernelLock(dataDir, 2000);
		expect(existsSync(kernelLockPath(dataDir))).toBe(true);
		releaseKernelLock(dataDir, 1000);
		expect(existsSync(kernelLockPath(dataDir))).toBe(false);
	});

	it("锁文件不存在时不抛错", () => {
		expect(() => releaseKernelLock(dataDir, 1)).not.toThrow();
	});
});

describe("formatLockDenied", () => {
	it("带上持有者信息，并给三条出路", () => {
		const lines = formatLockDenied({ pid: 4321, port: 8787, version: "0.121.3", cwd: "", startedAt: 0 }, "/tmp/x");
		const text = lines.join("\n");
		expect(text).toContain("4321");
		expect(text).toContain("8787");
		expect(text).toContain("--data-dir");
		expect(text).toContain("KEEL_ALLOW_MULTI_INSTANCE=1");
	});

	it("拿不到持有者时也不崩", () => {
		expect(formatLockDenied(null, "/tmp/x").join("\n")).toContain("未知进程");
	});
});

describe("kernelLockPath", () => {
	it("固定落在数据目录里的 kernel.lock", () => {
		expect(readFileSync).toBeTypeOf("function");
		expect(kernelLockPath("/data/x").replace(/\\/g, "/")).toBe("/data/x/kernel.lock");
	});
});

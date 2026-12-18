import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	acquireKernelLock,
	formatLockDenied,
	kernelLockPath,
	probeKernelProcess,
	readKernelLock,
	releaseKernelLock,
	STALE_AFTER_MS,
} from "../../shared/instance-lock.js";

let dataDir = "";

beforeEach(() => {
	dataDir = mkdtempSync(join(tmpdir(), "pi-kernel-lock-"));
});

afterEach(() => {
	rmSync(dataDir, { recursive: true, force: true });
});

function writeLock(payload: unknown): void {
	mkdirSync(dataDir, { recursive: true });
	writeFileSync(kernelLockPath(dataDir), typeof payload === "string" ? payload : JSON.stringify(payload));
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
		// identityProbe 显式给出 self：测试进程的 cmdline 不是 keel 入口（见下方 probe 用例）
		writeLock({ pid: process.pid, port: null, version: "", cwd: "", startedAt: Date.now() });
		expect(acquireKernelLock({ dataDir, pid: 888, identityProbe: () => "self" }).state).toBe("denied");
	});

	it("身份探针判为 other（pid 被别的 app 回收，Android/Termux）→ 接管陈旧锁", () => {
		// 持有者 pid 取本进程：保证 kill(pid,0) 判为存活，真正走到身份探针这一步
		writeLock({ pid: process.pid, port: 8787, version: "0.135.0", cwd: "", startedAt: Date.now() });
		const result = acquireKernelLock({ dataDir, pid: 889, identityProbe: () => "other" });
		expect(result.state).toBe("held");
		expect(readKernelLock(dataDir)?.pid).toBe(889);
	});

	it("身份探针无结论（unknown，平台不支持）→ 保守拒绝，不抢锁", () => {
		writeLock({ pid: process.pid, port: 8787, version: "0.135.0", cwd: "", startedAt: Date.now() });
		expect(acquireKernelLock({ dataDir, pid: 890, identityProbe: () => "unknown" }).state).toBe("denied");
		expect(readKernelLock(dataDir)?.pid).toBe(process.pid);
	});
});

describe("probeKernelProcess", () => {
	it("不存在的 pid → other", () => {
		// 取一个几乎肯定不存在的 pid：Linux 下 /proc 报 ENOENT，macOS 下 ps 退出码非 0；
		// Windows 没有 POSIX 探针，返回 unknown。
		expect(probeKernelProcess(2_147_483_000)).toBe(process.platform === "win32" ? "unknown" : "other");
	});

	it.skipIf(!["linux", "android"].includes(process.platform))("keel-entry cmdline → self", async () => {
		const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)", "/tmp/keel.mjs"], {
			stdio: "ignore",
		});
		try {
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(probeKernelProcess(child.pid as number)).toBe("self");
		} finally {
			child.kill("SIGKILL");
		}
	});

	it.skipIf(!["linux", "android"].includes(process.platform))("vreemde cmdline → other", () => {
		// 测试进程本身是没有 keel 入口的 node/vitest 进程。
		expect(probeKernelProcess(process.pid)).toBe("other");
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

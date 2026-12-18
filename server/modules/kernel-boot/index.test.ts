import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bootKernel } from "./index.js";

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "kernel-boot-"));
	dirs.push(dir);
	return dir;
}
const opts = (dataDir: string) => ({ dataDir, port: 1234, cwd: dataDir, version: "1.0.0", restartChild: false });

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	vi.restoreAllMocks();
	delete process.env.KEEL_ALLOW_MULTI_INSTANCE;
});

describe("kernel-boot", () => {
	it("空数据目录：拿到锁并写明持有者", async () => {
		const dir = tempDir();
		const boot = await bootKernel(opts(dir));
		expect(boot.lockState).toBe("held");
		expect(boot.lockPath).toBeTruthy();
		const payload = JSON.parse(readFileSync(boot.lockPath as string, "utf8"));
		expect(payload.pid).toBe(process.pid);
		expect(payload.port).toBe(1234);
	});

	it("已被本进程持有时拒绝启动：打印 FATAL 并 exit(1)", async () => {
		const dir = tempDir();
		await bootKernel(opts(dir));
		const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			throw new Error(`exit:${code}`);
		}) as never);
		vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(bootKernel(opts(dir))).rejects.toThrow("exit:1");
		expect(exit).toHaveBeenCalledWith(1);
	});

	it("KEEL_ALLOW_MULTI_INSTANCE=1：显式关掉单实例约束", async () => {
		const dir = tempDir();
		process.env.KEEL_ALLOW_MULTI_INSTANCE = "1";
		const boot = await bootKernel(opts(dir));
		expect(boot.lockState).toBe("disabled");
	});
});

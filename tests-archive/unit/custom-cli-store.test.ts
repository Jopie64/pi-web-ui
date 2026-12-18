import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { customCliDocPath, customCliStore } from "../../server/custom-cli-store.js";

/**
 * 「我的 CLI」= 用户存下来的自定义 CLI 启动配置（新建对话下拉里直接点开）。
 * 这里守的是两件事：形状规范化（executable/args 会进 spawn，不能含糊）与版本化文档的拒写口径。
 */
let dataDir: string;

beforeEach(() => {
	dataDir = mkdtempSync(join(tmpdir(), "keel-custom-cli-"));
});

afterEach(() => {
	rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

describe("custom-cli-store", () => {
	it("保存后可列出，名字缺省取可执行文件名", async () => {
		const store = customCliStore(dataDir);
		expect(store.list()).toEqual([]);
		const saved = await store.save({ executable: "/usr/local/bin/my-cli", args: ["--fast"] });
		expect(saved.name).toBe("my-cli");
		expect(store.list()).toMatchObject([
			{ id: saved.id, name: "my-cli", executable: "/usr/local/bin/my-cli", args: ["--fast"] },
		]);
		const onDisk = JSON.parse(readFileSync(customCliDocPath(dataDir), "utf8")) as {
			version: number;
			clis: Array<{ id: string }>;
		};
		expect(onDisk.version).toBe(1);
		expect(onDisk.clis[0]?.id).toBe(saved.id);
	});

	it("同一份配置重复保存只留一条，改名沿用原 id 与创建时间", async () => {
		const store = customCliStore(dataDir);
		const first = await store.save({ executable: "/bin/demo", args: ["a"] });
		const again = await store.save({ executable: "/bin/demo", args: ["a"] });
		expect(store.list()).toHaveLength(1);
		expect(again.id).toBe(first.id);

		const renamed = await store.save({ id: first.id, name: "演示", executable: "/bin/demo", args: ["a"] });
		expect(renamed).toMatchObject({ id: first.id, name: "演示", createdAt: first.createdAt });
		expect(store.list()).toHaveLength(1);
	});

	it("删除不存在的 id 返回 false，删除已存在的返回 true", async () => {
		const store = customCliStore(dataDir);
		const saved = await store.save({ executable: "/bin/demo" });
		expect(await store.remove("missing-id-0000")).toBe(false);
		expect(await store.remove(saved.id)).toBe(true);
		expect(store.list()).toEqual([]);
	});

	it("可执行文件为空 / 带控制字符 / 参数非字符串都拒绝", async () => {
		const store = customCliStore(dataDir);
		await expect(store.save({ executable: "   " })).rejects.toThrow(/executable/);
		await expect(store.save({ executable: "/bin/de\u0000mo" })).rejects.toThrow(/executable/);
		await expect(store.save({ executable: "/bin/demo", args: ["ok", 3 as unknown as string] })).rejects.toThrow(/args/);
		expect(store.list()).toEqual([]);
	});

	it("版本不认识时只读：列得出来，但拒写且原文件不动", async () => {
		const file = customCliDocPath(dataDir);
		const original = JSON.stringify(
			{ version: 99, clis: [{ id: "keepme-0001", executable: "/bin/keep" }] },
			null,
			"\t",
		);
		writeFileSync(file, original, "utf8");
		const store = customCliStore(dataDir);
		expect(store.list()).toEqual([]);
		await expect(store.save({ executable: "/bin/demo" })).rejects.toThrow();
		expect(readFileSync(file, "utf8")).toBe(original);
	});
});

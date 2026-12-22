/**
 * 构建期烘进壳里的协议常量必须与单源一致（「忘了跑 `node scripts/gen-desktop-protocol.mjs` 就红」）。
 *
 * 为什么需要这条守卫：协议版本从 v70 bump 到 v71 时（协议簇上收 `shared/`）没人重跑生成器，
 * `desktop/protocol-expectation.ts` 停在 70，桌面壳构建期读不到源文件就直接 ENOENT 挂掉
 * （0.136.0 的 desktop-release 三平台全红）。旧守卫在 `tests-archive/` 里不参与 CI，所以这里补一份。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DESKTOP_EXPECTED_PROTOCOL, DESKTOP_KERNEL_MIN_SHELL } from "./protocol-expectation.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

describe("desktop/protocol-expectation.ts 与单源对表", () => {
	it("协议版本跟着 shared/protocol-version.ts（生成器单源）", () => {
		const match = /export const PROTOCOL_VERSION = (\d+);/.exec(read("shared/protocol-version.ts"));
		expect(match?.[1]).toBeTruthy();
		const source = Number(match![1]);
		expect(DESKTOP_EXPECTED_PROTOCOL).toBe(source);
		expect(read("desktop/protocol-expectation.ts")).toContain(`DESKTOP_EXPECTED_PROTOCOL = ${source};`);
	});

	it("内核兼容下限跟着 server/kernel-identity.ts 的 KERNEL_MIN_SHELL", () => {
		const match = /export const KERNEL_MIN_SHELL = (\d+);/.exec(read("server/kernel-identity.ts"));
		expect(match?.[1]).toBeTruthy();
		expect(DESKTOP_KERNEL_MIN_SHELL).toBe(Number(match![1]));
	});

	it("生成器读的就是 shared/ 那份单源（协议簇上收后不再有 server/protocol-version.ts）", () => {
		const generator = read("scripts/gen-desktop-protocol.mjs");
		expect(generator).toContain('join(root, "shared", "protocol-version.ts")');
		expect(generator).not.toContain('"server", "protocol-version.ts"');
	});
});

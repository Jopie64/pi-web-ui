/**
 * 造一个「真的存在」的可执行文件桩（跨平台）。
 *
 * 用途：`resolveCliExecutableLaunch` 会校验 CLI 真的存在，所以驱动单测不能拿
 * `/usr/local/bin/xxx` 这种 POSIX 绝对路径当假路径——在 Windows 上它必然解析失败
 * （本地红、Linux CI 绿）。这里按平台造出可被解析的载体：
 * - Windows：空 `<name>.exe`（`unwrapExecutable` 只看扩展名与存在性）；
 * - POSIX：同名脚本 + 0o755（`X_OK` 校验要过）。
 *
 * 返回 `{ base, resolved }`：`base` 传给 `executablePath`，`resolved` 是启动规格里应出现的路径。
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function stubExecutable(base: string): { base: string; resolved: string } {
	mkdirSync(dirname(base), { recursive: true });
	if (process.platform === "win32") {
		const file = `${base}.exe`;
		writeFileSync(file, "");
		return { base, resolved: file };
	}
	writeFileSync(base, "#!/bin/sh\nexit 0\n", "utf8");
	chmodSync(base, 0o755);
	return { base, resolved: base };
}

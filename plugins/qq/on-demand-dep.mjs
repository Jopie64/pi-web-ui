import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * 取用「运行时才装上」的依赖（QQ 的 silk-wasm / ffmpeg-static / 扫码 SDK 共用）。
 *
 * 不能用装完之后的裸 `import("pkg")`：Node 的 ESM 与 CJS 解析共用一份 package.json
 * 读取缓存。首次解析发生在依赖装好之前时，「没有这个包裹」的结论会被缓存到进程结束，
 * 之后即使 npm 已经装好，同一个进程里再 import / require.resolve 都只会重复那条
 * `Cannot find package '…/index.js'`（重启服务才恢复）。既然依赖就在 host.dir 下，
 * 这里装完直接定位入口文件、按 file URL 导入，绕开那份缓存。
 *
 * 返回 null 表示 host.ensureDeps 判定安装失败（调用方自己决定报什么错）。
 */
export async function importOnDemand(host, name, spec = name) {
	if (!(await host?.ensureDeps?.([spec]))) return null;
	const dir = String(host?.dir ?? "").trim() || process.cwd();
	let entry = "";
	try {
		entry = createRequire(join(dir, "index.mjs")).resolve(name);
	} catch {
		// 进程里已缓存了「装之前」的失败结论：resolve 也会被挡住，只能直接读 package.json。
		entry = entryFromPackageJson(join(dir, "node_modules", ...String(name).split("/")));
	}
	if (!entry) throw new Error(`依赖 ${name} 已安装但找不到入口文件，请重新安装插件依赖`);
	return import(pathToFileURL(entry).href);
}

/** 按 Node 的约定（exports["."] → main → index.js）从 package.json 定位入口。 */
export function entryFromPackageJson(pkgDir) {
	let pkg;
	try {
		pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
	} catch {
		return "";
	}
	const candidates = [];
	const push = (value) => {
		if (typeof value === "string") candidates.push(value);
		else if (value && typeof value === "object" && !Array.isArray(value)) {
			for (const key of ["node", "import", "default", "require"]) push(value[key]);
		}
	};
	const exp = pkg?.exports;
	push(exp && typeof exp === "object" && !Array.isArray(exp) && "." in exp ? exp["."] : exp);
	push(pkg?.main);
	candidates.push("index.js");
	for (const rel of candidates) {
		if (!rel) continue;
		const abs = join(pkgDir, rel);
		if (existsSync(abs)) return abs;
	}
	return "";
}

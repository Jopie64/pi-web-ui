/** 插件激活的工作区文件边界：授权根判断 + WorkspaceFS/跨目录 FS 适配；不反向依赖激活编排。 */
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { assertInsideRoots, isInsideRoots } from "../path-boundary.js";
import { WorkspaceFS, globToRegExp } from "../plugin-facilities.js";
import { normalizeGrantPath, type PluginGrantsStore } from "../plugin-grants.js";
import type { CrossDirFs } from "../plugin-host.js";

export interface ActivationWorkspacePort {
	readonly cwdValue: string;
	readonly workspaceRoots: string[];
	readonly grants: PluginGrantsStore;
	isInsideWorkspace(abs: string): boolean;
}

export function createActivationWorkspace(
	port: ActivationWorkspacePort,
	pluginId: string,
): { workspaceFs: WorkspaceFS; crossDirFs: CrossDirFs } {
	const workspaceFs = new WorkspaceFS(() => port.cwdValue);
	const allowAbs = (p: string): string => {
		const abs = normalizeGrantPath(p);
		if (!abs) throw new Error("路径必须是绝对路径");
		if (port.isInsideWorkspace(abs) || port.grants.has(pluginId, abs)) return abs;
		throw new Error(`目录未授权：先 await host.fs.requestAccess(dir)（${abs}）`);
	};
	const grantRoots = (): string[] => [
		port.cwdValue,
		...port.workspaceRoots,
		...(port.grants.list().find((g) => g.pluginId === pluginId)?.paths ?? []),
	];
	const target = async (p: string): Promise<string> => {
		const abs = allowAbs(p);
		assertInsideRoots(abs, grantRoots(), "插件路径");
		return abs;
	};
	const crossDirFs: CrossDirFs = {
		list: async (dir) => {
			const ents = await readdir(await target(dir), { withFileTypes: true });
			return ents
				.slice(0, 2000)
				.map((e) => ({ name: e.name, type: e.isDirectory() ? ("dir" as const) : ("file" as const) }));
		},
		read: async (p) => readFile(await target(p)),
		readText: async (p, maxBytes) => {
			const buf = await readFile(await target(p));
			const cap = Math.max(1024, Math.min(Number(maxBytes ?? 2 * 1024 * 1024), 8 * 1024 * 1024));
			return buf.subarray(0, cap).toString("utf8");
		},
		write: async (p, data) => {
			const abs = await target(p);
			await mkdir(dirname(abs), { recursive: true });
			await writeFile(abs, data);
		},
		remove: async (p) => {
			await rm(await target(p), { recursive: true, force: true });
		},
		stat: async (p) => {
			const abs = await target(p);
			const st = await stat(abs);
			return {
				name: basename(abs),
				type: st.isDirectory() ? "dir" : "file",
				size: st.isDirectory() ? 0 : st.size,
				mtime: Number(st.mtimeMs) || 0,
			};
		},
		mkdir: async (dir) => {
			await mkdir(await target(dir), { recursive: true });
		},
		append: async (p, data) => {
			const abs = await target(p);
			await mkdir(dirname(abs), { recursive: true });
			await writeFile(abs, data, { flag: "a" });
		},
		glob: async (dir, pattern) => {
			const pat = String(pattern ?? "")
				.trim()
				.replace(/\\/g, "/");
			if (!pat) throw new Error("globPath: pattern 为空");
			const re = globToRegExp(pat);
			const base = await target(dir);
			const roots = grantRoots();
			const out: string[] = [];
			const stack: string[] = [base];
			let walked = 0;
			while (stack.length && walked < 2000 && out.length < 500) {
				const cur = stack.pop()!;
				let ents;
				try {
					ents = await readdir(cur, { withFileTypes: true });
				} catch {
					continue;
				}
				for (const e of ents) {
					if (walked++ >= 2000 || out.length >= 500) break;
					const abs = join(cur, e.name);
					const rel = abs
						.slice(base.length)
						.replace(/\\/g, "/")
						.split("/")
						.filter((s) => s.length > 0)
						.join("/");
					if (e.isDirectory()) {
						// 目录符号链接指到授权范围外：不进去（读写同一条线）。
						if (e.isSymbolicLink() && !isInsideRoots(abs, roots)) continue;
						if (re.test(rel) || re.test(`${rel}/`)) out.push(abs);
						stack.push(abs);
					} else if (re.test(rel)) {
						out.push(abs);
					}
				}
			}
			return out;
		},
	};
	return { workspaceFs, crossDirFs };
}

import { existsSync, readFileSync } from "node:fs";
import { writeAtomicSync } from "./atomic-file.js";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

function ptyPackageDir(): string | null {
	try {
		return dirname(dirname(require.resolve("node-pty")));
	} catch {
		return null;
	}
}

function patchFile(pkgDir: string, rel: string, find: string, replace: string): void {
	try {
		const file = join(pkgDir, rel);
		if (!existsSync(file)) return;
		const src = readFileSync(file, "utf8");
		if (src.includes(replace)) return;
		if (!src.includes(find)) return;
		writeAtomicSync(file, src.replace(find, replace));
	} catch {}
}

export interface NodePtyPatch {
	rel: string;
	find: string;
	replace: string;
}

export const NODE_PTY_PATCHES: readonly NodePtyPatch[] = [
	{
		rel: "lib/windowsConoutConnection.js",
		find: "console.warn('Unexpected ConoutWorkerMessage', message);",
		replace: "break; // pi-web-ui: ignore Node --watch worker messages",
	},
	{
		rel: "lib/windowsPtyAgent.js",
		find: "agent.on('message', function (message) {\n                clearTimeout(timeout);\n                resolve(message.consoleProcessList);\n            });",
		replace: [
			"            agent.on('message', function (message) {",
			"                // pi-web-ui: ignore Node --watch messages on the fork channel",
			"                if (message && Array.isArray(message.consoleProcessList)) {",
			"                    clearTimeout(timeout);",
			"                    resolve(message.consoleProcessList);",
			"                }",
			"            });",
		].join("\n"),
	},
	{
		rel: "lib/conpty_console_list_agent.js",
		find: "var consoleProcessList = getConsoleProcessList(shellPid);\nprocess.send({ consoleProcessList: consoleProcessList });\nprocess.exit(0);",
		replace: [
			"try {",
			"    var consoleProcessList = getConsoleProcessList(shellPid);",
			"    process.send({ consoleProcessList: consoleProcessList });",
			"} catch (e) {",
			"    process.send({ consoleProcessList: [] });",
			"}",
			"process.exit(0);",
		].join("\n"),
	},
	{
		rel: "lib/windowsPtyAgent.js",
		// DLL 分支的 dispose 只挂在 _outSocket 'data' 上；自然退出后不再有 data，worker 线程永不终止（#1191）。
		find: [
			"                this._ptyNative.kill(this._pty, this._useConptyDll);",
			"                this._outSocket.on('data', function () {",
		].join("\n"),
		replace: [
			"                this._ptyNative.kill(this._pty, this._useConptyDll);",
			"                // pi-web-ui: 无后续 data 也要终止 ConoutConnection worker（#1191）",
			"                this._conoutSocketWorker.dispose();",
			"                this._outSocket.on('data', function () {",
		].join("\n"),
	},
];

export function applyNodePtyPatches(pkgDir: string): void {
	for (const patch of NODE_PTY_PATCHES) patchFile(pkgDir, patch.rel, patch.find, patch.replace);
}

function applyPatches(): void {
	const pkgDir = ptyPackageDir();
	if (!pkgDir) return;
	applyNodePtyPatches(pkgDir);
}

applyPatches();

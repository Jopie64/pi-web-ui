// scripts/lib/npm-pack.mjs
// 「打出一个能直接发布的 tarball」的唯一入口：npm pack → 归一化 bin 可执行位 → 复查。
// 为什么不让 npm 自己发目录：npm publish <目录> 内部会重新 pack，权限位又回到平台默认值，
// 归一化白做。所以发布链路只认这里产出的文件，见 scripts/publish-npm.mjs。
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { npmCall, runCollect } from "./npm-cli.mjs";
import { checkWorkspaceRuntimeDeps } from "./npm-manifest.mjs";
import { normalizeNpmTarball, inspectNpmTarball } from "./npm-tarball.mjs";

const REQUIRED_BUILD_OUTPUTS = ["dist/server/index.js", "dist/server/resolve-global-sdk.js", "web/dist/index.html"];

export class PackageError extends Error {}

/** 工作区包（keel-engine）的运行时依赖必须已经写进根 package.json，否则装完全局必然 ERR_MODULE_NOT_FOUND（#1228）。 */
function assertWorkspaceRuntimeDeps(root) {
	const { missing } = checkWorkspaceRuntimeDeps(root);
	if (missing.length) {
		throw new PackageError(
			`根 package.json 缺 keel-engine 的运行时依赖声明：${missing.join("、")}（见 keel-engine/package.json）`,
		);
	}
}

/** 没构建就打包，会静默发出「缺 dist 的包」；宁可在包成之前拦下。 */
function assertBuildOutputs(root) {
	const missing = REQUIRED_BUILD_OUTPUTS.filter((entry) => !existsSync(join(root, entry)));
	if (missing.length) throw new PackageError(`缺少构建产物：${missing.join("、")}（先跑 npm run build:release）`);
}

/** npm pack --json 的输出可能混着脚本日志，且 npm 10 返回数组 `[{ filename }]`、npm 11 返回对象 `{"pkg": { filename }}`。 */
function extractPackInfo(parsed) {
	if (Array.isArray(parsed)) return parsed.find((item) => item?.filename);
	if (parsed && typeof parsed === "object") {
		if (parsed.filename) return parsed;
		return Object.values(parsed).find((item) => item && typeof item === "object" && item.filename);
	}
	return undefined;
}

function parsePackOutput(text) {
	for (const [open, close] of [
		["{", "}"],
		["[", "]"],
	]) {
		const end = text.lastIndexOf(close);
		if (end === -1) continue;
		for (let start = text.lastIndexOf(open, end); start !== -1; start = text.lastIndexOf(open, start - 1)) {
			try {
				const info = extractPackInfo(JSON.parse(text.slice(start, end + 1)));
				if (info?.filename) return info;
			} catch {
				// 继续向前找真正的 JSON 起点
			}
		}
	}
	throw new PackageError(`看不懂 npm pack 的输出：\n${text.trim()}`);
}

function writeAtomic(file, buffer) {
	const temporary = `${file}.tmp`;
	writeFileSync(temporary, buffer);
	renameSync(temporary, file);
}

/**
 * @param {{ root: string, destination?: string }} options destination 省略时用 root 下的 cwd 约定（npm 默认）
 * @returns {Promise<{ file: string, filename: string, size: number, changes: { name: string, from: number, to: number }[], inspection: ReturnType<typeof inspectNpmTarball> }>}
 */
export async function packAndNormalize({ root, destination }) {
	assertWorkspaceRuntimeDeps(root);
	assertBuildOutputs(root);
	if (destination) mkdirSync(destination, { recursive: true });
	const argv = ["pack", "--json"];
	if (destination) argv.push("--pack-destination", destination);
	const result = await runCollect(npmCall(argv, { cwd: root }), { echo: false });
	if (result.code !== 0) throw new PackageError(`npm pack 失败：\n${result.out.trim()}`);

	const info = parsePackOutput(result.out);
	const file = resolve(destination ?? root, info.filename);
	const original = readFileSync(file);
	const { buffer, changes } = normalizeNpmTarball(original);
	if (changes.length) writeAtomic(file, buffer);
	return { file, filename: info.filename, size: statSync(file).size, changes, inspection: inspectNpmTarball(buffer) };
}

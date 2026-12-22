// scripts/lib/npm-manifest.mjs
// 根 package.json 是**唯一**的发布运行时依赖清单：`keel-engine/` 的源码会被 tsc 编译进
// `dist/keel-engine/`，但它的依赖声明在 `keel-engine/package.json` —— 两份清单没有联动时，
// 发出去的包就会缺运行时依赖（用户全局安装后启动即 ERR_MODULE_NOT_FOUND，issue #1228）。
// 这里只做一件事：把「工作区包的运行时依赖 ⊆ 根清单（deps / optionalDeps / peerDeps）」变成可检查的判定。
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DECLARED_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];

/** 根清单里声明过的运行时包名集合（发布后会被 npm 安装的都在这里）。 */
export function declaredRuntimeDeps(rootPkg) {
	return new Set(DECLARED_FIELDS.flatMap((field) => Object.keys(rootPkg?.[field] ?? {})));
}

/** 工作区包依赖里，根清单没声明的包名（顺序稳定，便于报错/测试比对）。 */
export function undeclaredWorkspaceDeps(rootPkg, workspaceDeps = {}) {
	const declared = declaredRuntimeDeps(rootPkg);
	return Object.keys(workspaceDeps).filter((name) => !declared.has(name));
}

/** 读仓库根与 keel-engine 的 package.json：返回根清单与缺声明的包名。 */
export function checkWorkspaceRuntimeDeps(root) {
	const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const workspacePkg = JSON.parse(readFileSync(join(root, "keel-engine", "package.json"), "utf8"));
	return {
		rootPkg,
		workspaceDeps: workspacePkg.dependencies ?? {},
		missing: undeclaredWorkspaceDeps(rootPkg, workspacePkg.dependencies ?? {}),
	};
}

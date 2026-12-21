/**
 * 通用引擎会话的受管沙盒操作：创建 / 重置 / 转永久 / 导出 / 差异 / 写回源项目 / 销毁。
 *
 * 为什么单列一个邻居文件：这些方法只围绕 `SandboxManager` + 当前工作目录打转，
 * 与对话/轮次的运行态无关；错误一律落成通知而不是抛出（差异走 `sandbox_diff` 帧）。
 * 沙盒实例与工作目录仍归 `UniversalSession`（端口 `SandboxOpsHost`）。
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import type { ServerMessage } from "../../shared/protocol.js";
import type { SandboxManager } from "../sandbox-service.js";

export interface SandboxOpsHost {
	engine: string;
	cwd(): string;
	sandboxes(): SandboxManager;
	flushSnapshot(): void;
	notice(level: "info" | "warning" | "error", text: string, textEn: string): void;
	setCwd(path: string): Promise<void>;
	send(message: ServerMessage): void;
}

export async function createUniversalSandbox(
	host: SandboxOpsHost,
	_opts: { name?: string; sourcePath?: string; ephemeral?: boolean },
): Promise<void> {
	try {
		throw new Error(
			`引擎 ${host.engine} 不支持受管沙盒执行，请使用 pi。 Engine "${host.engine}" does not support managed sandbox execution; use pi.`,
		);
	} catch (err) {
		host.notice(
			"error",
			`创建沙盒失败：${(err as Error).message}`,
			`Failed to create sandbox: ${(err as Error).message}`,
		);
	}
}

export async function resetUniversalSandbox(host: SandboxOpsHost, path?: string): Promise<void> {
	const target = path?.trim() || host.cwd();
	try {
		const { sandbox, copiedFiles } = await host
			.sandboxes()
			.withLifecycle(target, async (_info, lifecycle) => lifecycle.reset());
		host.flushSnapshot();
		host.notice(
			"info",
			sandbox.sourcePath
				? `🔄 已重置沙盒「${sandbox.name}」（重新从源项目同步 ${copiedFiles} 个文件）`
				: `🔄 已清空并重置沙盒「${sandbox.name}」`,
			sandbox.sourcePath
				? `🔄 Reset sandbox "${sandbox.name}" (re-synced ${copiedFiles} files from source)`
				: `🔄 Cleared and reset sandbox "${sandbox.name}"`,
		);
	} catch (err) {
		host.notice(
			"error",
			`重置沙盒失败：${(err as Error).message}`,
			`Failed to reset sandbox: ${(err as Error).message}`,
		);
	}
}

export async function persistUniversalSandbox(host: SandboxOpsHost, path?: string): Promise<void> {
	const target = path?.trim() || host.cwd();
	try {
		const sandbox = await host.sandboxes().persist(target);
		host.flushSnapshot();
		host.notice(
			"info",
			`📌 沙盒「${sandbox.name}」已转为永久保留`,
			`📌 Sandbox "${sandbox.name}" is now saved permanently`,
		);
	} catch (err) {
		host.notice(
			"error",
			`转换永久沙盒失败：${(err as Error).message}`,
			`Failed to persist sandbox: ${(err as Error).message}`,
		);
	}
}

export async function promoteUniversalSandbox(
	host: SandboxOpsHost,
	targetPath: string,
	path?: string,
	switchToTarget = true,
): Promise<void> {
	const sbxTarget = path?.trim() || host.cwd();
	try {
		const { sandbox, targetPath: resolvedTarget, copiedFiles } = await host.sandboxes().promote(sbxTarget, targetPath);
		if (switchToTarget) {
			await host.setCwd(resolvedTarget);
		}
		host.notice(
			"info",
			`📤 已将沙盒「${sandbox.name}」导出为正式项目：${resolvedTarget}（共 ${copiedFiles} 个文件）`,
			`📤 Exported sandbox "${sandbox.name}" to formal project: ${resolvedTarget} (${copiedFiles} files)`,
		);
	} catch (err) {
		host.notice(
			"error",
			`导出沙盒失败：${(err as Error).message}`,
			`Failed to export sandbox: ${(err as Error).message}`,
		);
	}
}

export async function diffUniversalSandbox(host: SandboxOpsHost, path?: string, requestId?: string): Promise<void> {
	const target = path?.trim() || host.cwd();
	try {
		const res = await host.sandboxes().diffWithSource(target);
		host.send({
			type: "sandbox_diff",
			diff: {
				requestId,
				expectedRevision: res.expectedRevision,
				sandboxId: res.sandbox.id,
				path: res.sandbox.path,
				sourcePath: res.sourcePath,
				added: res.added,
				modified: res.modified,
				deleted: res.deleted,
				unchangedCount: res.unchangedCount,
			},
		});
	} catch (err) {
		host.send({
			type: "sandbox_diff",
			diff: {
				requestId,
				sandboxId: "",
				path: target,
				added: [],
				modified: [],
				deleted: [],
				unchangedCount: 0,
				error: (err as Error).message,
			},
		});
	}
}

export async function applyUniversalSandboxToSource(
	host: SandboxOpsHost,
	path: string | undefined,
	expectedRevision: string,
): Promise<void> {
	const target = path?.trim() || host.cwd();
	try {
		const { sandbox, sourcePath, copiedFiles, deletedFiles } = await host
			.sandboxes()
			.withLifecycle(target, async (_info, lifecycle) => lifecycle.applyToSource(expectedRevision));
		const delSuffixZh = deletedFiles ? `，清理 ${deletedFiles} 个已删除文件` : "";
		const delSuffixEn = deletedFiles ? `, pruned ${deletedFiles} deleted files` : "";
		host.notice(
			"info",
			`✅ 已将沙盒「${sandbox.name}」中的改动同步回源项目：${sourcePath}（同步 ${copiedFiles} 个文件${delSuffixZh}）`,
			`✅ Applied changes from sandbox "${sandbox.name}" back to source project: ${sourcePath} (${copiedFiles} files synced${delSuffixEn})`,
		);
	} catch (err) {
		host.notice(
			"error",
			`写回源项目失败：${(err as Error).message}`,
			`Failed to apply sandbox changes to source: ${(err as Error).message}`,
		);
	}
}

export async function destroyUniversalSandbox(host: SandboxOpsHost, path: string): Promise<void> {
	const target = path?.trim() || host.cwd();
	try {
		const sbx = await host.sandboxes().withLifecycle(target, async (sbx, lifecycle) => {
			if (host.cwd() === sbx.path || host.cwd().startsWith(sbx.path + "/")) {
				const fallback = sbx.sourcePath && existsSync(sbx.sourcePath) ? sbx.sourcePath : homedir();
				await host.setCwd(fallback);
			}
			await lifecycle.destroy();
			return sbx;
		});
		host.notice("info", `🗑️ 已销毁沙盒「${sbx.name}」`, `🗑️ Destroyed sandbox "${sbx.name}"`);
	} catch (err) {
		host.notice(
			"error",
			`销毁沙盒失败：${(err as Error).message}`,
			`Failed to destroy sandbox: ${(err as Error).message}`,
		);
	}
}

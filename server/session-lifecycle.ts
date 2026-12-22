import type { DispatchSession } from "./engine-service.js";
import type { EngineId } from "../shared/protocol.js";
import type { SessionDirectory } from "./session-directory.js";

export interface LifecycleDeleteOptions {
	path: string;
	engine?: EngineId;
	force?: boolean;
	cs: DispatchSession;
	sessionDirectory?: SessionDirectory;
}

/**
 * 统一协调跨引擎会话删除生命周期：
 * - 非强制删除：直接走目标引擎 `deleteSession`（若引擎仍在运行中由其给出保护提示）；
 * - 强制删除（`force: true`）：先对运行中对话执行 `dismissConversation(id, true, true)`（自动中止并移出），
 *   再落盘删除（盘删干净后跨引擎目录下一次读自然看不到它）。
 */
export async function deleteSessionWithLifecycle(opts: LifecycleDeleteOptions): Promise<void> {
	const { path, engine, force, cs, sessionDirectory } = opts;
	const running = sessionDirectory?.findRunningConversation(path, engine);
	if (force && running?.conv.isStreaming) {
		try {
			await cs.dismissConversation(running.conv.id, true, true);
		} catch {}
	}
	await cs.deleteSession(path);
}

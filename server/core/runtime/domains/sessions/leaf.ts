/**
 * 叶指针复位的唯一实现（回滚、会话树导航的失败恢复共用）。
 *
 * 职责：把 `branch()` / `resetLeaf()` 之后的重建上下文收成一步，失败时吞错（不掩盖原始错误）。
 * 边界：只动内存游标与 agent 上下文，不写盘、不 reload；转录是 append-only 的，回滚/跳转本身都不落盘。
 */
import type { MessageEditSession } from "../../contracts/turns.js";

/** 叶指针复位：只动内存游标（转录 append-only，回滚不写盘）。失败就当没救回来，不掩盖原始错误。 */
export function restoreLeaf(editor: MessageEditSession, leafId: string | null): void {
	try {
		if (leafId) editor.branch(leafId);
		else editor.resetLeaf();
	} catch {}
	try {
		editor.rebuildMessages();
	} catch {}
}

import {
	createQueuedEntry,
	reconcileQueuedEntries,
	removeQueuedEntry,
	toQueuedPromptItems,
	type QueuedMessageEntry,
} from "../../queue-utils.js";
import type { QueuedPromptItem } from "../../protocol.js";

export type QueueKind = "steer" | "followUp";

export interface ConversationQueueView {
	steering: string[];
	followUp: string[];
	entries: {
		steering: QueuedPromptItem[];
		followUp: QueuedPromptItem[];
	};
}

export interface QueueEntryOptions {
	id?: string;
	images?: QueuedMessageEntry["images"];
	attachments?: QueuedMessageEntry["attachments"];
	createdAt?: number;
}

/**
 * 一个对话的两条排队（steer / followUp）。增删规则单源在 `queue-utils.ts`，
 * 这里只负责「按 kind 分开持有」与出队顺序，避免第二条实现漂移。
 */
export class ConversationQueues {
	private readonly lists: Record<QueueKind, QueuedMessageEntry[]> = { steer: [], followUp: [] };
	private rewriteDepth = 0;
	private deferred: Partial<Record<QueueKind, readonly string[]>> = {};

	enqueue(kind: QueueKind, text: string, opts?: QueueEntryOptions): QueuedMessageEntry {
		const entry = createQueuedEntry(text, opts);
		this.lists[kind] = [...this.lists[kind], entry];
		return entry;
	}

	/**
	 * 以 SDK 的 `queue_update` 为准对齐镜像（#1055）：文本相同的条目沿用原条目（保住 id/图片/附件），
	 * 多出来的新建、少了的丢弃——镜像从此有内容，「撤回」才定位得到。
	 */
	sync(kind: QueueKind, texts: readonly string[]): void {
		const pool = [...this.lists[kind]];
		this.lists[kind] = texts.map((text) => {
			const at = pool.findIndex((entry) => entry.text === text);
			if (at >= 0) return pool.splice(at, 1)[0]!;
			return createQueuedEntry(text);
		});
	}

	remove(kind: QueueKind, query: { id?: string; text?: string; index?: number }): QueuedMessageEntry | undefined {
		const before = this.lists[kind];
		const after = removeQueuedEntry(before, query);
		if (after.length === before.length) return undefined;
		this.lists[kind] = after;
		return before.find((entry) => !after.includes(entry));
	}

	/** 出队用于投递：先取队列再交给调用方，队列立刻变空（返回副本）。 */
	take(kind: QueueKind): QueuedMessageEntry[] {
		const taken = this.lists[kind];
		this.lists[kind] = [];
		return taken;
	}

	clear(kind?: QueueKind): void {
		if (kind) {
			this.lists[kind] = [];
			return;
		}
		this.lists.steer = [];
		this.lists.followUp = [];
	}

	/** SDK clearQueue 会同步发出空 queue_update：重投前用捕获的完整条目恢复本地事实。 */
	replace(kind: QueueKind, entries: readonly QueuedMessageEntry[]): void {
		this.lists[kind] = [...entries];
	}

	entries(kind: QueueKind): readonly QueuedMessageEntry[] {
		return this.lists[kind];
	}

	texts(kind: QueueKind): string[] {
		return this.lists[kind].map((entry) => entry.text);
	}

	/**
	 * SDK clearQueue + 逐条重投期间，中间的 queue_update 只是重建过程。
	 * 暂存最后状态，等完整幸存序列投回后一次对账，避免同文条目错配图片。
	 */
	beginRewrite(): void {
		this.rewriteDepth += 1;
	}

	endRewrite(): boolean {
		if (this.rewriteDepth === 0) throw new Error("queue rewrite is not active");
		this.rewriteDepth -= 1;
		if (this.rewriteDepth > 0) return false;
		const deferred = this.deferred;
		this.deferred = {};
		let changed = false;
		for (const kind of ["steer", "followUp"] as const) {
			const texts = deferred[kind];
			if (texts) changed = this.applyReconcile(kind, texts) || changed;
		}
		return changed;
	}

	/** SDK 的 queue_update 只有文本：按顺序合并，保留同文不同图的完整载荷。 */
	reconcile(kind: QueueKind, texts: readonly string[]): boolean {
		if (this.rewriteDepth > 0) {
			this.deferred[kind] = [...texts];
			return false;
		}
		return this.applyReconcile(kind, texts);
	}

	private applyReconcile(kind: QueueKind, texts: readonly string[]): boolean {
		const before = this.lists[kind];
		const after = reconcileQueuedEntries(before, texts);
		if (after.length === before.length && after.every((entry, index) => entry === before[index])) return false;
		this.lists[kind] = after;
		return true;
	}

	/** 快照唯一投影：文本字段保留旧客户端兼容，entries 是结构化事实源。 */
	view(): ConversationQueueView {
		return {
			steering: this.texts("steer"),
			followUp: this.texts("followUp"),
			entries: {
				steering: toQueuedPromptItems(this.entries("steer")),
				followUp: toQueuedPromptItems(this.entries("followUp")),
			},
		};
	}

	size(kind: QueueKind): number {
		return this.lists[kind].length;
	}

	total(): number {
		return this.lists.steer.length + this.lists.followUp.length;
	}
}

/**
 * 按 `(conversationId, clientId)` 去重的有界幂等闸（端到端幂等单源）。
 *
 * 防止网络重连、多端共享转发、前端连击等场景下同一条 `clientId` 的提示词
 * 在服务端被重复受理两次；按对话分桶并限制每桶容量，避免长会话内存增长。
 */
export class PromptIdempotencyGate {
	private readonly seen = new Map<string, Set<string>>();

	constructor(private readonly maxPerConversation = 256) {}

	/**
	 * 尝试认领 `(conversationId, clientId)`：
	 * - 未提供 `clientId` 时直接放行（兼容内部唤醒等无键调用）；
	 * - 首次出现返回 `true` 并记账；
	 * - 重复出现返回 `false`，调用方应幂等忽略。
	 */
	claim(conversationId: string, clientId?: string): boolean {
		if (!clientId) return true;
		let bucket = this.seen.get(conversationId);
		if (bucket?.has(clientId)) return false;
		if (!bucket) {
			bucket = new Set<string>();
			this.seen.set(conversationId, bucket);
		}
		bucket.add(clientId);
		if (bucket.size > this.maxPerConversation) {
			const oldest = bucket.values().next().value;
			if (oldest !== undefined) bucket.delete(oldest);
		}
		return true;
	}

	/** 留队重投（如压缩期 `PromptParking`）前撤销认领，确保门开排空时能正常重投。 */
	release(conversationId: string, clientId?: string): void {
		if (!clientId) return;
		const bucket = this.seen.get(conversationId);
		if (!bucket) return;
		bucket.delete(clientId);
		if (bucket.size === 0) this.seen.delete(conversationId);
	}
}

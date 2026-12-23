/**
 * QQ 会话入站目标缓存与主动回复记账：
 * - 按 msgId 记录最近入站消息的 replyTarget（含各自的 msgSeq 维度），供 `qq_reply` 按 msg_id 分别回复；
 * - 按会话单元（scopeKey）记录当前活跃 runId 与是否已通过 `qq_reply` 主动回复，
 *   让 `run_end` 在已主动回复时只清理状态、不再重复发送整段兜底消息。
 */
export class ReplyTargetStore {
	constructor(maxEntries = 200) {
		this.maxEntries = maxEntries;
		this.byMsgId = new Map();
		this.latestByScope = new Map();
		this.activeRunByScope = new Map();
		this.repliedByScope = new Map();
		this.repliedByRun = new Map();
		this.contextByScope = new Map();
	}

	pushContext(scopeKey, text, maxLines = 30) {
		const line = String(text || "").trim();
		if (!scopeKey || !line) return;
		const list = this.contextByScope.get(scopeKey) || [];
		list.push(line);
		if (list.length > maxLines) list.splice(0, list.length - maxLines);
		this.contextByScope.set(scopeKey, list);
	}

	peekContext(scopeKey, limit = 10) {
		const list = this.contextByScope.get(scopeKey);
		if (!list || list.length === 0) return [];
		return list.slice(-limit);
	}

	drainContext(scopeKey) {
		const list = this.contextByScope.get(scopeKey);
		if (!list || list.length === 0) return [];
		this.contextByScope.delete(scopeKey);
		return list;
	}

	record(scopeKey, target, { speaker = "" } = {}) {
		if (!scopeKey || !target || typeof target !== "object") return;
		const cleanTarget = { ...target };
		delete cleanTarget.__nextSeq;
		const entry = {
			scopeKey,
			target: cleanTarget,
			speaker: String(speaker || ""),
			at: Date.now(),
		};
		this.latestByScope.set(scopeKey, entry);
		const msgId = String(cleanTarget.msgId || "").trim();
		if (msgId) {
			this.byMsgId.delete(msgId);
			this.byMsgId.set(msgId, entry);
			while (this.byMsgId.size > this.maxEntries) {
				const oldestKey = this.byMsgId.keys().next().value;
				this.byMsgId.delete(oldestKey);
			}
		}
	}

	resolve({ msgId, scopeKey } = {}) {
		const id = String(msgId || "").trim();
		if (id && this.byMsgId.has(id)) {
			return this.byMsgId.get(id);
		}
		if (scopeKey && this.latestByScope.has(scopeKey)) {
			return this.latestByScope.get(scopeKey);
		}
		if (!scopeKey) {
			// 未指定 scopeKey 时，优先回落到最近活跃且有待决 run 的会话，其次唯一会话。
			const activeScopes = [...this.activeRunByScope.keys()];
			if (activeScopes.length === 1 && this.latestByScope.has(activeScopes[0])) {
				return this.latestByScope.get(activeScopes[0]);
			}
			let latest = null;
			for (const entry of this.latestByScope.values()) {
				if (!latest || entry.at > latest.at) latest = entry;
			}
			return latest;
		}
		return null;
	}

	beginRun(scopeKey, runId = "") {
		if (!scopeKey) return;
		this.repliedByScope.set(scopeKey, 0);
		if (runId) {
			this.activeRunByScope.set(scopeKey, runId);
			this.repliedByRun.set(runId, 0);
		}
	}

	attachRunId(scopeKey, runId) {
		if (!scopeKey || !runId) return;
		this.activeRunByScope.set(scopeKey, runId);
		const count = this.repliedByScope.get(scopeKey) || 0;
		this.repliedByRun.set(runId, Math.max(count, this.repliedByRun.get(runId) || 0));
	}

	markReplied(scopeKey) {
		if (!scopeKey) return;
		this.repliedByScope.set(scopeKey, (this.repliedByScope.get(scopeKey) || 0) + 1);
		const runId = this.activeRunByScope.get(scopeKey);
		if (runId) {
			this.repliedByRun.set(runId, (this.repliedByRun.get(runId) || 0) + 1);
		}
	}

	wasReplied({ scopeKey, runId } = {}) {
		if (runId && (this.repliedByRun.get(runId) || 0) > 0) return true;
		if (scopeKey && (this.repliedByScope.get(scopeKey) || 0) > 0) return true;
		return false;
	}

	finishRun({ scopeKey, runId } = {}) {
		if (runId) this.repliedByRun.delete(runId);
		if (scopeKey) {
			const active = this.activeRunByScope.get(scopeKey);
			if (!runId || active === runId) {
				this.activeRunByScope.delete(scopeKey);
				this.repliedByScope.delete(scopeKey);
			}
		}
	}
}

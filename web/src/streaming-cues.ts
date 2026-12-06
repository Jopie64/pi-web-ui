/**
 * 运行态边沿判定（完成/开始提示音、未读打勾的唯一来源）。
 *
 * 不变量：只有「本拍真实看到运行态翻转」才出 cue。切会话那一拍活动快照可能是缓存里的旧快照
 * （`activeStreaming === null`），此时一律以会话摘要为准——否则「离开时还在跑、回来时早已结束」的
 * 旧 `true` 会在回访历史会话时再响一次完成音。
 * 不负责：播哪个音、怎么提醒（见 `web/src/app/use-app-notifications-tts.ts`）。
 */
interface StreamingCueFinished {
	id: string;
	title?: string;
	isActive: boolean;
	isSubagent: boolean;
}

interface StreamingCuesDiff {
	startCue: boolean;
	finishedConvs: StreamingCueFinished[];
	nextMap: Map<string, boolean>;
}

export interface StreamingCueConversation {
	id: string;
	title?: string;
	isStreaming?: boolean;
	completionPending?: boolean;
	canceled?: boolean;
	error?: string;
	isSubagent?: boolean;
}

export function diffStreamingCues(
	prevMap: Map<string, boolean> | null,
	activeId: string | null,
	/** `null` = 活动快照尚未被服务端确认（刚从缓存恢复），运行态交给会话摘要代言。 */
	activeStreaming: boolean | null,
	conversations: readonly StreamingCueConversation[],
	prevActiveId?: string | null,
	activeCompletionPending = false,
): StreamingCuesDiff {
	const currentMap = new Map<string, boolean>();
	for (const c of conversations) {
		currentMap.set(c.id, !!c.isStreaming || !!c.completionPending);
	}
	if (activeId && activeStreaming !== null) {
		currentMap.set(activeId, activeStreaming || activeCompletionPending);
	}

	if (prevMap === null) {
		return {
			startCue: false,
			finishedConvs: [],
			nextMap: currentMap,
		};
	}

	let startCue = false;
	if (activeId && activeStreaming !== null && (prevActiveId === undefined || prevActiveId === activeId)) {
		const prevActive = prevMap.get(activeId);
		if (prevActive === false && activeStreaming === true) {
			startCue = true;
		}
	}

	const finishedConvs: StreamingCueFinished[] = [];
	for (const [id, wasStreaming] of prevMap.entries()) {
		if (!wasStreaming) continue;
		if (currentMap.has(id) && !currentMap.get(id)) {
			const c = conversations.find((item) => item.id === id);
			if (c?.canceled || c?.error) continue;
			finishedConvs.push({
				id,
				title: c?.title,
				isActive: id === activeId,
				isSubagent: !!c?.isSubagent,
			});
		}
	}

	return {
		startCue,
		finishedConvs,
		nextMap: currentMap,
	};
}

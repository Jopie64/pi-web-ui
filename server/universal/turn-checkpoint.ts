/**
 * 回合检查点：把在飞的流式段与待定工具结果以 2s 防抖落盘，
 * 崩溃/断连后转录不至于丢一整轮。
 *
 * 从 universal-session.ts 的巨型类里抽出（同一个文件目录下的协作对象）。
 */
import type { UiMessage } from "../../shared/protocol.js";
import { stripMarkers } from "../markers/index.js";
import type { UniversalSessionStore } from "./session-store.js";
import type { ActiveUniversalTurn } from "./turn-plan.js";

export interface TurnCheckpointHost {
	isDisposed: () => boolean;
	isCurrentTurn: (turn: ActiveUniversalTurn) => boolean;
	store: UniversalSessionStore;
}

const CHECKPOINT_DELAY_MS = 2000;

export function checkpointTurn(host: TurnCheckpointHost, turn: ActiveUniversalTurn): void {
	if (host.isDisposed() || turn.conv.isEphemeral) return;
	if (!host.isCurrentTurn(turn)) return;
	if (turn.checkpointTimer) {
		clearTimeout(turn.checkpointTimer);
		turn.checkpointTimer = null;
	}
	const extra: UiMessage[] = [];
	if (turn.streamingMessage && turn.streamingMessage.content.length > 0) {
		const cleaned = turn.streamingMessage.content.filter(
			(block) => !(block.type === "thinking" && !(typeof block.thinking === "string" && block.thinking.trim())),
		);
		if (cleaned.length > 0) {
			const hasMarker = turn.streamingText.includes("[[");
			extra.push({
				...turn.streamingMessage,
				content: hasMarker
					? cleaned.map((b) =>
							b.type === "text" && typeof b.text === "string" ? { ...b, text: stripMarkers(b.text) } : b,
						)
					: cleaned,
			});
		}
	}
	if (turn.pendingToolResults.length > 0) {
		extra.push(...turn.pendingToolResults);
	}
	if (extra.length === 0) return;
	host.store.queueWrite(turn.cwd, {
		...turn.conv,
		messages: [...turn.conv.messages, ...extra],
		updatedAt: Date.now(),
	});
}

export function scheduleTurnCheckpoint(host: TurnCheckpointHost, turn: ActiveUniversalTurn): void {
	if (host.isDisposed() || turn.conv.isEphemeral || turn.checkpointTimer) return;
	turn.checkpointTimer = setTimeout(() => {
		turn.checkpointTimer = null;
		checkpointTurn(host, turn);
	}, CHECKPOINT_DELAY_MS);
	turn.checkpointTimer.unref?.();
}

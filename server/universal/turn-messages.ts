/**
 * 回合消息收口：把流式段推进转录、清掉空思考块与纯空白段、落工具结果。
 *
 * 从 universal-session.ts 的巨型类里抽出（同一个文件目录下的协作对象）。
 * 只操作 `ActiveUniversalTurn` 自身，不需要会话端口。
 */
import type { UiTextBlock } from "../../shared/protocol.js";
import { stripMarkers } from "../markers/index.js";
import type { ActiveUniversalTurn } from "./turn-plan.js";

/**
 * Push the in-flight assistant stretch into the conversation and reset the
 * streaming accumulators. Called at steer boundaries and when a turn settles.
 */
export function flushAssistantStretch(turn: ActiveUniversalTurn): void {
	if (turn.streamingText) turn.markerText += turn.streamingText;
	if (turn.streamingMessage) {
		if (turn.streamingText.includes("[[")) {
			for (const block of turn.streamingMessage.content) {
				if (block.type === "text") {
					(block as UiTextBlock).text = stripMarkers((block as UiTextBlock).text);
				}
			}
		}
		// 落盘前清掉纯空白 thinking 块，避免对话结束后多出空思考胶囊
		turn.streamingMessage.content = turn.streamingMessage.content.filter(
			(block) => !(block.type === "thinking" && !(typeof block.thinking === "string" && block.thinking.trim())),
		);
		// 首 token 之前就插队时这一段是空的：推进转录只会在对话里留一个空气泡。
		if (turn.streamingMessage.content.length > 0) {
			turn.stretchStartId ??= turn.streamingMessage.id;
			turn.conv.messages.push(turn.streamingMessage);
		}
		turn.streamingMessage = null;
	}
	if (turn.pendingToolResults.length > 0) {
		turn.conv.messages.push(...turn.pendingToolResults);
		turn.pendingToolResults = [];
	}
	turn.streamingThinking = "";
	turn.streamingText = "";
	turn.streamingBlockRaw = "";
}

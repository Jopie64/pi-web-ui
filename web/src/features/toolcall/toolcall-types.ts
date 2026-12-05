import type { ToolStatus, UiMessage, UiToolCallBlock } from "../../types";
import type { UiSlotEntry } from "../../ui-slots";

export interface ToolView {
	result?: UiMessage;
	liveOutput?: string;
	/** 这条消息本身在流式（只覆盖当前流式那条消息）。 */
	streaming: boolean;
	/** 整轮还在跑（回合级）：多工具回合里前一个结果先到、后一个仍在跑时，不能把后一个判成「已中断」。 */
	turnStreaming?: boolean;
	status?: ToolStatus;
}

export type KillBashHandler = () => void;

export type ToolStatusClass = "ok" | "run" | "err" | "idle";

export interface ToolCallBlockProps {
	block: UiToolCallBlock;
	view: ToolView;
	onKillBash?: KillBashHandler;
	wrap?: boolean;
	showImages?: boolean;
	forceOpen?: boolean;
	uiContextToolCall?: UiSlotEntry[];
	uiToolCardFooter?: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
}

/**
 * 前端对「卡片类工具」的唯一入口。
 *
 * 为什么要这一层：卡片的渲染分支在多个组件里（消息块、工具卡、检查器、安静模式折叠），
 * 每个都直接写 `name === "present_files"` 时，工具改名 / 新增卡片工具不会有任何编译期提示，
 * 而线上表现是「执行成功但用户看不到」——#1189 就是这么来的。
 *
 * 边界：这里只回答「这个名字是不是卡片类、叫什么」。具体渲染哪种卡片仍由各组件自己决定
 * （它们本来就认识自己的数据形状）；本层**不**做渲染、也不猜 details。
 */
export {
	AGENT_BOT_TOOL_NAME,
	ASK_USER_QUESTION_TOOL_NAME,
	PRESENT_FILES_TOOL_NAME,
	isTranscriptCardTool,
} from "../../shared/tool-surface.js";

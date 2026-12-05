/**
 * 回合级 streaming 的读取口：工具卡片判「已中断」看的是**整轮是否还在跑**，不是消息级 streaming
 * （pi 会把中间那条 assistant 消息先落进 messages，多工具回合里消息级标记会误判，#1113）。
 *
 * 边界：只在聊天视图由 `WorkspaceShell` 提供；其它视图（画布日志、群聊只读转录）读到 false——
 * 那些都是历史转录，未完成的调用判「已中断」正是想要的。加这条不要往 `Message` 上再挂 prop：
 * 它是行数棘轮文件，一个布尔值不值得长胖。
 */
import { createContext, useContext, type ReactNode } from "react";

const TurnStreamingContext = createContext(false);

export function TurnStreamingProvider({ streaming, children }: { streaming: boolean; children: ReactNode }) {
	return <TurnStreamingContext.Provider value={streaming}>{children}</TurnStreamingContext.Provider>;
}

export function useTurnStreaming(): boolean {
	return useContext(TurnStreamingContext);
}

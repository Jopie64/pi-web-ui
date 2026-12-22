/**
 * 会话级智能体档案：创建/使用一条对话时可携带的专属提示词、工具与技能范围。
 *
 * 与 Bot 的分工：Bot 是设备中心的持久智能体（群协作 / 记忆 / 租约）；本档案只是某条对话
 * 自己的执行偏好，随会话转录落盘，未提供时一律沿用全局设置。
 */
export interface ConversationAgentProfile {
	/** 引用设置里保存的提示词模板名（scope=prompt 或全量预设中的提示词字段）；找不到退回全局。 */
	promptPreset?: string;
	/** 自定义提示词：append 追加到最终系统提示词末尾；replace 替换全局人格模板（保留工具/技能/目录段）。 */
	systemPrompt?: string;
	promptMode?: "append" | "replace";
	/** 工具白名单：undefined = 跟随全局；[] = 全部关闭。 */
	tools?: string[];
	/** 技能白名单：undefined = 跟随全局；[] = 全部隐藏。 */
	skills?: string[];
}

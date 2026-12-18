/** 工具审批规则的线上类型：server 负责规则库与匹配，web 只读形状。 */

export type ApprovalRuleAction = "ask" | "deny" | "allow";

export type ApprovalRuleField = "command" | "path" | "params";

export type ApprovalRuleMatchKind = "regex" | "glob" | "contains" | "prefix" | "outside_workspace";

export interface ApprovalRule {
	id: string;
	enabled: boolean;
	tools: string[];
	field: ApprovalRuleField;
	match: ApprovalRuleMatchKind;
	value: string;
	action: ApprovalRuleAction;
	label: string;
	labelEn?: string;
	reason?: string;
	reasonEn?: string;
	categoryId?: string;
	builtin?: boolean;
	/**
	 * 按能力匹配（与 `tools` 取交集语义）：出现时这条规则只作用于**带这些能力**的调用。
	 * 调用方拿不到能力（pi 侧 / 未知来源的 MCP 工具）时不命中，仍由 `tools` 名字匹配兜底。
	 */
	capabilities?: string[];
}

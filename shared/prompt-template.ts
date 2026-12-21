/**
 * 系统提示词模板的纯函数核心：Web 设置面板与宿主提示词组装共用。
 * 这里只放与运行态无关的类型、常量与纯函数；需要 i18n 文案的组装逻辑留在 server/prompt-composer.ts。
 */

/**
 * 内置默认提示词配置的来源顺序（= 设置面板的行顺序 = DEFAULT_PROMPT_TEMPLATE 的拼装顺序）。
 * 与出厂默认一致：人格 → 行为要求 → 项目上下文 → 工具 → 行内标记引导 → 技能 → 工作目录 → 追加段 → 插件开发指南（默认停用）。
 */
export const PROMPT_TOKENS = [
	"soul",
	"guidelines",
	"context",
	"tools",
	"markers",
	"skills",
	"cwd",
	"append",
	"plugin_dev",
] as const;

export const READONLY_PROMPT_SOURCES = ["tools", "markers", "plugin_dev", "context", "skills", "cwd"] as const;

export type PromptToken = (typeof PROMPT_TOKENS)[number];

export const DEFAULT_PROMPT_DISABLED: string[] = ["plugin_dev"];

export function isReadonlyPromptSource(token: string): boolean {
	return (READONLY_PROMPT_SOURCES as readonly string[]).includes(token);
}

/**
 * 已下线的历史来源：
 * - `{{terminal}}`（终端工具引导）、`{{persona}}`（平台/模式约束，改由 platform-constraints 无条件注入）、
 * - `{{pi_docs}}`（pi 文档指引）。
 * 老模板/老预设里残留这些 token 时渲染为空——不留字面量，也不复活该段文本。
 */
export const LEGACY_PROMPT_TOKENS: readonly string[] = ["terminal", "persona", "pi_docs"];

export function isLegacyPromptToken(token: string): boolean {
	return LEGACY_PROMPT_TOKENS.includes(token);
}

/** 是否仍是当前在册的来源（存量设置里的已下线来源用这个判定剔除）。 */
export function isPromptToken(token: string): boolean {
	return (PROMPT_TOKENS as readonly string[]).includes(token);
}

export const DEFAULT_PROMPT_TEMPLATE = PROMPT_TOKENS.map((t) => `{{${t}}}`).join("\n\n");

const TOKEN_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

export function collectTemplateTokens(template: string): string[] {
	const out: string[] = [];
	for (const m of template.matchAll(TOKEN_RE)) {
		if (!out.includes(m[1])) out.push(m[1]);
	}
	return out;
}

export function effectiveTemplate(template: string): string {
	const t = (template ?? "").trim();
	return t || DEFAULT_PROMPT_TEMPLATE;
}

export function overrideOf(overrides: Record<string, string> | undefined, token: string): string {
	const v = overrides?.[token];
	return v && v.trim() ? v : "";
}

export function renderPromptTemplate(
	template: string,
	texts: Record<string, string>,
	overrides: Record<string, string> | undefined,
	disabled?: Set<string> | string[],
): string {
	const dis = disabled instanceof Set ? disabled : new Set(disabled ?? []);
	return effectiveTemplate(template).replace(TOKEN_RE, (full, name: string) => {
		if (dis.has(name)) return "";
		if (isLegacyPromptToken(name)) return "";
		const ov = overrideOf(overrides, name);
		const base = Object.prototype.hasOwnProperty.call(texts, name) ? (texts[name] ?? "") : undefined;
		if (name === "append") {
			// {{append}} 采用叠加语义：保留 APPEND_SYSTEM.md 自动段并追加用户自定义覆盖。
			const parts = [base, ov].filter((part): part is string => typeof part === "string" && part.trim().length > 0);
			return parts.length > 0 ? [...new Set(parts)].join("\n\n") : "";
		}
		if (ov) return ov;
		return base !== undefined ? base : full;
	});
}

export function renderDefaultPrompt(texts: Record<string, string>, disabled?: Set<string> | string[]): string {
	return renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, texts, undefined, disabled);
}

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/gu;

export function estimatePromptTokens(text: string): number {
	if (!text) return 0;
	const cjk = text.match(CJK_RE)?.length ?? 0;
	return Math.ceil(cjk + (text.length - cjk) / 4);
}

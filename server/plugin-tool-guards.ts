/**
 * 工具守卫的评估：插件注册的 tool-pre / tool-post 处理器按加载顺序执行，
 * 带超时、异常弃权与运行时诊断；拒绝文案统一由 protocol 的 verdict 生成。
 *
 * 为什么单列一个邻居文件：这里只依赖「已加载插件表」与诊断口；
 * 插件表仍归 PluginManager（端口 PluginToolGuardsHost）。
 */
import type {
	ToolPostHandler,
	ToolPreHandler,
	ToolPostRequest,
	ToolPreRequest,
} from "./core/runtime/plugin-tool-guard.js";
import {
	applyPostEdit,
	denialText,
	freezeParams,
	isBlockingDecision,
	normalizePostEdit,
	normalizePreDecision,
	withGuardTimeout,
} from "./core/runtime/plugin-tool-guard.js";
import type { LoadedPlugin } from "./plugins.js";

export interface PluginToolGuardsHost {
	loadedPlugins(): Iterable<LoadedPlugin>;
	pushRuntimeDiag(pluginId: string, msg: string): void;
}

export type ToolGuardVerdict =
	| { decision: "allow" }
	| { decision: "deny"; reason?: string; reasonEn?: string }
	| { decision: "ask"; reason?: string; reasonEn?: string };

export type ToolGuardDenialVerdict = Exclude<ToolGuardVerdict, { decision: "allow" }>;

export async function evaluatePluginToolPre(
	host: PluginToolGuardsHost,
	req: ToolPreRequest,
	_lang: string = "en",
): Promise<{ verdict: ToolGuardVerdict; pluginId?: string }> {
	const frozen: ToolPreRequest = {
		toolName: req.toolName,
		params: freezeParams(req.params),
		conversationId: req.conversationId,
	};
	const loadedSnapshot = [...host.loadedPlugins()];
	for (const p of loadedSnapshot) {
		for (const h of p.preGuards ?? []) {
			let raw: unknown;
			try {
				raw = await withGuardTimeout(Promise.resolve().then(() => (h as ToolPreHandler)(frozen)));
			} catch (err) {
				console.error(`[plugin:${p.info.id}] tool-pre guard failed (abstained):`, err);
				host.pushRuntimeDiag(p.info.id, `tool-pre guard threw, abstained (${req.toolName})`);
				continue;
			}
			if (raw === undefined) continue;
			const d = normalizePreDecision(raw);
			if (!isBlockingDecision(d)) continue;
			host.pushRuntimeDiag(p.info.id, `tool-pre ${d.decision} ${req.toolName} (by ${p.info.id})`);
			return { verdict: d, pluginId: p.info.id };
		}
	}
	return { verdict: { decision: "allow" } };
}

export async function evaluatePluginToolPost(
	host: PluginToolGuardsHost,
	req: ToolPostRequest,
	lang: string = "en",
): Promise<{ content?: Array<{ type: string; text?: string }>; pluginIds: string[] } | undefined> {
	let content = Array.isArray((req.result as { content?: unknown } | null)?.content)
		? ([...(req.result as { content: Array<{ type: string; text?: string }> }).content] as Array<{
				type: string;
				text?: string;
			}>)
		: undefined;
	const base = { ...(req.result as Record<string, unknown>), ...(content ? { content: [...content] } : {}) } as {
		content?: Array<{ type: string; text?: string }>;
		[k: string]: unknown;
	};
	let touched = false;
	const pluginIds: string[] = [];
	const frozenReq: ToolPostRequest = {
		toolName: req.toolName,
		params: freezeParams(req.params),
		result: req.result,
		conversationId: req.conversationId,
	};
	const postLoadedSnapshot = [...host.loadedPlugins()];
	for (const p of postLoadedSnapshot) {
		for (const h of p.postGuards ?? []) {
			let raw: unknown;
			try {
				raw = await withGuardTimeout(Promise.resolve().then(() => (h as ToolPostHandler)(frozenReq)));
			} catch (err) {
				console.error(`[plugin:${p.info.id}] tool-post guard failed (skipped):`, err);
				host.pushRuntimeDiag(p.info.id, `tool-post guard threw, skipped (${req.toolName})`);
				continue;
			}
			const edit = normalizePostEdit(raw);
			if (!edit) continue;
			const merged = applyPostEdit(base, edit, lang);
			base.content = merged.content;
			Object.assign(base, merged);
			touched = true;
			pluginIds.push(p.info.id);
			host.pushRuntimeDiag(p.info.id, `tool-post edited ${req.toolName} (by ${p.info.id})`);
		}
	}
	if (!touched) return undefined;
	return { content: base.content, pluginIds };
}

export function pluginGuardDenialText(verdict: ToolGuardDenialVerdict, pluginId: string, lang: string = "en"): string {
	return denialText(verdict, pluginId, lang);
}

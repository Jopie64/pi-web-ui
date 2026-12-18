/**
 * 会话所有者路由的提示与拒绝回执：一条对话挂在哪个引擎里，就由哪个引擎发回执。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。持有者列表由组合根注入。
 */
import type { EngineHolder } from "../../engine-owner-route.js";
import { resolveOwnerRoute } from "../../engine-owner-route.js";
import { ENGINE_CATALOG } from "../../../shared/engine-catalog.js";
import type { EngineId } from "../../../shared/protocol.js";

export interface OwnerRouting {
	engineLabel(engine: EngineId): string;
	noticeToClient(clientId: string, level: "info" | "warning" | "error", text: string, textEn: string): void;
	refuseOwnerRoute(
		targetId: string,
		route: Exclude<ReturnType<typeof resolveOwnerRoute>, { kind: "ok" }>,
		whatZh: string,
		whatEn: string,
	): void;
}

export function createOwnerRouting(deps: { holders: () => Iterable<EngineHolder> }): OwnerRouting {
	/** 引擎的展示名（只来自引擎目录单源 `ENGINE_CATALOG`）。 */
	function engineLabel(engine: EngineId): string {
		return ENGINE_CATALOG[engine]?.name ?? engine.toUpperCase();
	}

	/** 给某个连接发一条回执：它挂在哪个引擎里就由哪个引擎发（与当前活动引擎无关）。 */
	function noticeToClient(clientId: string, level: "info" | "warning" | "error", text: string, textEn: string): void {
		for (const holder of deps.holders()) {
			const cs = holder.service.get(clientId);
			if (cs) {
				cs.emitNotice(level, text, textEn);
				return;
			}
		}
	}

	/** 跨客户端路由失败时的如实回执（别再报「会话不存在」这种错口径）。 */
	function refuseOwnerRoute(
		targetId: string,
		route: Exclude<ReturnType<typeof resolveOwnerRoute>, { kind: "ok" }>,
		whatZh: string,
		whatEn: string,
	): void {
		switch (route.kind) {
			case "no-owner":
				noticeToClient(
					targetId,
					"warning",
					"对方已经没有这条对话了（刚结束或被关闭），左栏稍后自动刷新",
					"That conversation is gone on the other side (just closed); the list refreshes shortly.",
				);
				return;
			case "unsupported": {
				const name = engineLabel(route.holder.engine);
				noticeToClient(
					targetId,
					"warning",
					`这条对话在 ${name} 引擎里，该引擎暂不支持${whatZh} —— 请到使用 ${name} 引擎的页面继续操作，或从历史对话里重新打开`,
					`That conversation lives in the ${name} engine, which does not support ${whatEn} yet — continue on a page using the ${name} engine, or reopen it from History.`,
				);
				return;
			}
			case "target-detached": {
				const name = engineLabel(route.holder.engine);
				noticeToClient(
					targetId,
					"warning",
					`这条对话在 ${name} 引擎里，但当前页面没有挂载 ${name} 引擎（未安装或尚未连接），无法${whatZh}`,
					`That conversation lives in the ${name} engine, but this page has no ${name} engine attached (not installed or not connected), so ${whatEn} is not possible here.`,
				);
				return;
			}
		}
	}

	return { engineLabel, noticeToClient, refuseOwnerRoute };
}

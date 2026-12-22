/**
 * flag 期间的**客户端影子比对**：同一个左栏模型，用旧两帧算一遍（legacy）与用 `session_rows` 桥接算一遍（bridged），
 * 把差异列出来（只用于开发期人工验收时在控制台看，不影响渲染）。
 *
 * 比对的是「渲染出来的会话集合」与项目头的两个计数，不是 DOM —— 所以它抓的是数据层的不一致，
 * 视觉细节仍要人看。P2 删旧路径时本文件一起删。
 */
import type { SessionSummary } from "../../types";
import type { ProjectTreeEntry } from "./project-tree";

/** 渲染出来的会话身份（打开行认 `sessionId`，历史行认 `sessionId`；都缺时退回各自的主键）。 */
export function renderedIdentitiesOf(entry: ProjectTreeEntry): string[] {
	const out: string[] = [];
	for (const block of entry.orderedBlocks) {
		if (block.kind === "conversation") {
			for (const row of block.rows) out.push(String(row.c.sessionId ?? row.c.id));
		} else {
			out.push(String((block.target as SessionSummary).sessionId ?? block.target.path));
		}
	}
	return out;
}

/** 逐项目比对两个模型；返回人类可读的差异（空数组 = 一致）。 */
export function diffSessionRowModels(legacy: ProjectTreeEntry[], bridged: ProjectTreeEntry[]): string[] {
	const diffs: string[] = [];
	const byProject = (entries: ProjectTreeEntry[]) => new Map(entries.map((e) => [e.pNorm, e]));
	const legacyByProject = byProject(legacy);
	const bridgedByProject = byProject(bridged);
	const projects = new Set([...legacyByProject.keys(), ...bridgedByProject.keys()]);
	for (const project of projects) {
		const a = legacyByProject.get(project);
		const b = bridgedByProject.get(project);
		if (!a || !b) {
			diffs.push(`项目 ${project}: 只有${a ? "旧" : "新"}路径有这一项`);
			continue;
		}
		const idsA = renderedIdentitiesOf(a);
		const idsB = renderedIdentitiesOf(b);
		const setA = new Set(idsA);
		const setB = new Set(idsB);
		const missing = [...setA].filter((id) => !setB.has(id));
		const extra = [...setB].filter((id) => !setA.has(id));
		if (missing.length > 0) diffs.push(`项目 ${project}: 新路径少了 ${missing.length} 行（${missing.slice(0, 5).join(", ")}）`);
		if (extra.length > 0) diffs.push(`项目 ${project}: 新路径多了 ${extra.length} 行（${extra.slice(0, 5).join(", ")}）`);
		if (idsA.length !== setA.size) diffs.push(`项目 ${project}: 旧路径自身有重复行`);
		if (idsB.length !== setB.size) diffs.push(`项目 ${project}: 新路径自身有重复行`);
		if (a.actuallyRunningCount !== b.actuallyRunningCount) {
			diffs.push(`项目 ${project}: 在跑计数 旧=${a.actuallyRunningCount} 新=${b.actuallyRunningCount}`);
		}
		if (a.unreadCount !== b.unreadCount) {
			diffs.push(`项目 ${project}: 未读计数 旧=${a.unreadCount} 新=${b.unreadCount}`);
		}
	}
	return diffs;
}

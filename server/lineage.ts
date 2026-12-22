/**
 * 子代理血缘：`child → parent` 的一张边表（单源）。
 *
 * 设计稿 §2.5：血缘目前有三份记录（转录里的 `keel/subagent-child` 登记、会话文件的
 * `parentId`、运行行的 `parentId`），客户端再求并集算数。这里收成一张表：
 * 会话文件的 `parentId` 是唯一写入源，其余两份降级为兼容旧数据的导入源。
 *
 * 纯内存、无 IO、无依赖：谁写边、谁读边都由调用方决定（`SessionIndex` 灌，`session-frame` 读）。
 */
import { type SessionKey, sessionKeyId } from "../shared/session.js";

export interface LineageEdge {
	parent: SessionKey;
	depth: number;
}

const MAX_DEPTH = 16;

export class LineageIndex {
	/** childId → 边（含子会话原样的 key，避免从字符串键反推时丢大小写） */
	private readonly edges = new Map<string, LineageEdge & { child: SessionKey }>();
	/** parentId → 直接子会话（childId → 原样 key） */
	private readonly children = new Map<string, Map<string, SessionKey>>();

	/** 写一条边；`parent` 缺省 = 摘掉这条边。幂等（重复写 = 覆盖）。 */
	setEdge(child: SessionKey, parent: SessionKey | undefined, depth = 1): void {
		const childId = sessionKeyId(child);
		this.detach(childId);
		if (!parent) return;
		const parentId = sessionKeyId(parent);
		if (parentId === childId) return;
		if (this.wouldCycle(parentId, childId)) return;
		const d = Math.max(1, Math.min(MAX_DEPTH, Math.floor(depth) || 1));
		this.edges.set(childId, { parent, depth: d, child });
		let set = this.children.get(parentId);
		if (!set) {
			set = new Map();
			this.children.set(parentId, set);
		}
		set.set(childId, child);
	}

	/** 摘掉一条边（被接管的子会话改挂别人 / 脱离父子关系时用）。 */
	detach(child: SessionKey | string): void {
		const childId = typeof child === "string" ? child : sessionKeyId(child);
		const edge = this.edges.get(childId);
		if (!edge) return;
		this.edges.delete(childId);
		const parentId = sessionKeyId(edge.parent);
		const set = this.children.get(parentId);
		if (set) {
			set.delete(childId);
			if (set.size === 0) this.children.delete(parentId);
		}
	}

	parentOf(key: SessionKey): SessionKey | undefined {
		return this.edges.get(sessionKeyId(key))?.parent;
	}

	/** 根会话 = 0；子会话 = 1 + 父的深度（父不在表里时用写入时给的 depth）。 */
	depthOf(key: SessionKey): number {
		const id = sessionKeyId(key);
		const edge = this.edges.get(id);
		if (!edge) return 0;
		let d = 0;
		let cursor: string | undefined = id;
		const seen = new Set<string>();
		while (cursor && d <= MAX_DEPTH) {
			if (seen.has(cursor)) return edge.depth;
			seen.add(cursor);
			const next = this.edges.get(cursor);
			if (!next) break;
			d++;
			cursor = sessionKeyId(next.parent);
		}
		return d || edge.depth;
	}

	/** 直接子会话数（`SessionRow.lineage.childCount` 的唯一来源）。 */
	childCount(key: SessionKey): number {
		return this.children.get(sessionKeyId(key))?.size ?? 0;
	}

	childrenOf(key: SessionKey): SessionKey[] {
		return Array.from(this.children.get(sessionKeyId(key))?.values() ?? []);
	}

	clear(): void {
		this.edges.clear();
		this.children.clear();
	}

	size(): number {
		return this.edges.size;
	}

	/** 接上 `childId` 会让 `parentId` 变成自己的后代（环）→ 拒收。 */
	private wouldCycle(parentId: string, childId: string): boolean {
		let cursor: string | undefined = parentId;
		const seen = new Set<string>();
		let steps = 0;
		while (cursor && steps++ < MAX_DEPTH) {
			if (cursor === childId) return true;
			if (seen.has(cursor)) return true;
			seen.add(cursor);
			const edge = this.edges.get(cursor);
			cursor = edge ? sessionKeyId(edge.parent) : undefined;
		}
		return false;
	}
}

import type { EngineId } from "../../../shared/protocol.js";
import type { SubagentSnapshot } from "../../core/runtime/subagents.js";
import type { EngineService } from "../../engine-service.js";
import { probeEngine } from "../../engine-probe.js";
import type { UniversalAgentService } from "../../universal/universal-service.js";

/**
 * 跨引擎子代理桥（pi 会话 → 其它通用引擎）：
 * pi 的 conversation 工具 spawn 带 engine 参数时，走到这里在那台引擎的会话上派一个宿主侧子代理
 * （parentId 仍是 pi 的会话 id）；快照/停止/改向/等待（get/stop/steer/wait）也按会话 id 现查那台引擎。
 * 只覆盖走 EngineSeatService/UniversalSession 的引擎（claude/codex/agy/opencode/dsh/pi-acp）。
 */
export const EXTERNAL_SUBAGENT_ENGINES = ["claude", "codex", "agy", "opencode", "dsh", "pi-acp"] as const;

interface ExternalSeatConv {
	id: string;
	isSubagent?: boolean;
	subagentParentId?: string;
	subagentStreaming?: boolean;
}

interface ExternalSeatSession {
	conversations?: Map<string, ExternalSeatConv>;
	subagentDrivers?: { has?(id: string): boolean };
	subagentToSnapshot?(conv: unknown): SubagentSnapshot;
	resolveConversationAcrossProjects?(id: string): { conv?: ExternalSeatConv; cwd?: string };
	steerSubagent?(id: string, message: string): Promise<{ state?: string } | undefined | void>;
	stopSubagent?(id: string): Promise<void>;
	waitForSubagentChange?(ids: string[], opts: { timeoutMs: number; signal?: AbortSignal }): Promise<string>;
	spawnHostSubagent?(input: Record<string, unknown>): Promise<{ convId: string }>;
}

interface ExternalSubagentHit {
	engine: string;
	svc: UniversalAgentService;
	session: ExternalSeatSession;
	conv: ExternalSeatConv;
}

export interface ExternalSubagentsBridgeDeps {
	ensureEngine: (engine: EngineId) => EngineService;
	getUniversalInstances: () => Array<[string, UniversalAgentService]>;
}

const seatSessionsOf = (svc: UniversalAgentService): Map<string, ExternalSeatSession> | undefined =>
	(svc as unknown as { sessions?: Map<string, ExternalSeatSession> }).sessions;

export function createExternalSubagentsBridge(deps: ExternalSubagentsBridgeDeps) {
	const findExternalSubagentSession = (convId: string, clientId?: string): ExternalSubagentHit | undefined => {
		if (!convId) return undefined;
		const entries = deps.getUniversalInstances();
		const callerSeat = (svc: UniversalAgentService): ExternalSeatSession | undefined => {
			if (typeof clientId !== "string" || !clientId) return undefined;
			try {
				return (svc.get(clientId) ?? seatSessionsOf(svc)?.get(clientId)) as unknown as ExternalSeatSession | undefined;
			} catch {
				return undefined;
			}
		};
		const holder = (session: ExternalSeatSession | undefined): ExternalSeatConv | undefined => {
			const conv = session?.conversations?.get?.(convId);
			return conv && conv.isSubagent ? conv : undefined;
		};
		const liveHolder = (session: ExternalSeatSession, conv: ExternalSeatConv) =>
			Boolean(conv && (conv.subagentStreaming || session.subagentDrivers?.has?.(convId)));
		// ① 任一席位内存里正"活着"的这一条（流式/有驱动）——它才是权威副本
		for (const [engine, svc] of entries) {
			const sessions = seatSessionsOf(svc);
			if (!sessions || typeof sessions.values !== "function") continue;
			for (const session of sessions.values()) {
				const conv = holder(session);
				if (conv && liveHolder(session, conv)) return { engine, svc, session, conv };
			}
		}
		// ② 调用方自己的席位里持有
		for (const [engine, svc] of entries) {
			const session = callerSeat(svc);
			const conv = holder(session);
			if (conv) return { engine, svc, session: session!, conv };
		}
		// ③ 其它任一席位内存里持有（绝不拿磁盘快照去抢别的席位的活对话）
		for (const [engine, svc] of entries) {
			const sessions = seatSessionsOf(svc);
			if (!sessions || typeof sessions.values !== "function") continue;
			for (const session of sessions.values()) {
				const conv = holder(session);
				if (conv) return { engine, svc, session, conv };
			}
		}
		// ④ 没有任何席位在内存里持有：才按 id 跨项目从磁盘载回，优先载进调用方席位
		const fromDisk = (session: ExternalSeatSession | undefined): ExternalSeatConv | undefined => {
			if (!session || typeof session.resolveConversationAcrossProjects !== "function") return undefined;
			try {
				const resolved = session.resolveConversationAcrossProjects(convId).conv;
				if (resolved && resolved.isSubagent) {
					session.conversations?.set?.(convId, resolved);
					return resolved;
				}
			} catch {}
			return undefined;
		};
		for (const [engine, svc] of entries) {
			const session = callerSeat(svc);
			const conv = fromDisk(session);
			if (conv) return { engine, svc, session: session!, conv };
		}
		for (const [engine, svc] of entries) {
			const sessions = seatSessionsOf(svc);
			if (!sessions || typeof sessions.values !== "function") continue;
			for (const session of sessions.values()) {
				const conv = fromDisk(session);
				if (conv) return { engine, svc, session, conv };
			}
		}
		return undefined;
	};

	return {
		engineIds: EXTERNAL_SUBAGENT_ENGINES,
		spawn: async (input: {
			engine: string;
			clientId: string;
			parentId: string;
			cwd: string;
			prompt: string;
			type?: string;
			templateName?: string;
			model?: string;
			thinking?: string;
			notifyOnDone?: boolean | "manual";
			persist?: boolean;
			title?: string;
		}) => {
			const engine = typeof input.engine === "string" ? input.engine.trim() : "";
			if (!(EXTERNAL_SUBAGENT_ENGINES as readonly string[]).includes(engine))
				throw new Error(`engine "${engine}" 不支持跨引擎子代理（可选：${EXTERNAL_SUBAGENT_ENGINES.join(", ")}）`);
			try {
				const probe = await probeEngine(engine);
				if (probe && probe.installed === false) throw new Error(`引擎 ${engine} 未安装`);
			} catch (err) {
				if (err instanceof Error && err.message.includes("未安装")) throw err;
			}
			const svc = deps.ensureEngine(engine as EngineId) as UniversalAgentService;
			let session = svc.get?.(input.clientId) as unknown as ExternalSeatSession | undefined;
			if (!session) session = (await svc.attach(input.clientId, () => {})) as unknown as ExternalSeatSession;
			if (!session || typeof session.spawnHostSubagent !== "function")
				throw new Error(`引擎 ${engine} 不支持宿主派发子代理`);
			const res = await session.spawnHostSubagent({
				prompt: input.prompt,
				type: input.type,
				cwd: input.cwd,
				...(input.templateName ? { templateName: input.templateName } : {}),
				...(input.model ? { model: input.model } : {}),
				parentId: input.parentId,
				persist: input.persist === true,
				...(input.title ? { title: input.title } : {}),
				...(input.thinking ? { thinking: input.thinking } : {}),
				...(input.notifyOnDone !== undefined ? { notifyOnDone: input.notifyOnDone } : {}),
			});
			return { convId: res.convId };
		},
		get: (convId: string, clientId?: string) => {
			const hit = findExternalSubagentSession(convId, clientId);
			if (!hit) {
				for (const [, svc] of deps.getUniversalInstances()) {
					const seats = seatSessionsOf(svc);
					if (!seats) continue;
					for (const session of seats.values()) {
						const conv = session.conversations?.get?.(convId);
						if (conv && !conv.isSubagent) return { convId, detached: true as const, parentId: undefined };
					}
				}
				return undefined;
			}
			try {
				return typeof hit.session.subagentToSnapshot === "function"
					? hit.session.subagentToSnapshot(hit.conv)
					: undefined;
			} catch {
				return undefined;
			}
		},
		parentIds: () => {
			const out = new Set<string>();
			for (const [, svc] of deps.getUniversalInstances()) {
				const sessions = seatSessionsOf(svc);
				if (!sessions || typeof sessions.values !== "function") continue;
				for (const session of sessions.values()) {
					const convs = session.conversations;
					if (!convs || typeof convs.values !== "function") continue;
					for (const conv of convs.values()) {
						if (!conv || !conv.isSubagent || !conv.subagentParentId) continue;
						if (convs.get(conv.subagentParentId)) continue;
						out.add(conv.subagentParentId);
					}
				}
			}
			return out;
		},
		steer: async (convId: string, message: string, clientId?: string) => {
			const hit = findExternalSubagentSession(convId, clientId);
			if (!hit) return { state: "missed" };
			const res = hit.session.steerSubagent ? await hit.session.steerSubagent(convId, message) : undefined;
			return res && typeof res.state === "string" ? { state: res.state } : { state: "queued" };
		},
		stop: async (convId: string, clientId?: string) => {
			const hit = findExternalSubagentSession(convId, clientId);
			if (!hit) return;
			await hit.session.stopSubagent?.(convId);
		},
		wait: async (ids: string[], opts: { timeoutMs: number; signal?: AbortSignal }, clientId?: string) => {
			const bySession = new Map<ExternalSeatSession, string[]>();
			for (const id of ids) {
				const hit = findExternalSubagentSession(id, clientId);
				if (!hit) continue;
				const list = bySession.get(hit.session) ?? [];
				list.push(id);
				bySession.set(hit.session, list);
			}
			if (bySession.size === 0)
				return { reason: (opts?.signal?.aborted ? "aborted" : "timeout") as "aborted" | "timeout" };
			const waits: Promise<{ reason: "settled" | "timeout" | "aborted" }>[] = [];
			for (const [session, list] of bySession) {
				if (typeof session.waitForSubagentChange !== "function") continue;
				const pending = session.waitForSubagentChange(list, opts);
				waits.push(
					pending.then((r) => ({
						reason: r === "changed" ? "settled" : (r as "settled" | "timeout" | "aborted"),
					})),
				);
			}
			if (waits.length === 0)
				return { reason: (opts?.signal?.aborted ? "aborted" : "timeout") as "aborted" | "timeout" };
			return Promise.race(waits);
		},
	};
}

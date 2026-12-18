/**
 * 跨客户端的「谁的对话」路由（单源）。
 *
 * 事实：一个客户端 id 只活在**一个**引擎服务里（`EngineService.get(clientId)`），而进程里同时活着
 * 多个引擎实例（pi / claude / codex / agy / opencode / dsh / durable）。所以「另一处」行、
 * 跨页问卷、会话过户这些**以别人的会话为对象**的操作，路由键必须是**持有者所在的引擎**，
 * 不是**发起页当前的活动引擎** —— 后者只决定主聊天区画谁，跟那份 runtime 住哪儿无关。
 *
 * 旧口径（issue #1123 之前）按目标页的活动引擎去找来源：目标页切到 claude 后再点「过户」，
 * 会在 claude 服务里找 pi 的 runtime，找不到就误报「对方会话已不存在」/「当前引擎不支持过户」。
 * 这里把判定收成纯函数，组合根只负责把「活着的引擎实例」成对交进来。
 */
import type { EngineService } from "./engine-service.js";
import type { EngineId } from "../shared/protocol.js";

/** 一个活着的引擎实例：身份与实例成对出现（唯一来源 = 组合根的 `engineHolders()`）。 */
export interface EngineHolder {
	engine: EngineId;
	service: EngineService;
}

/** 需要「持有者引擎」才能做的跨客户端操作（都是 `EngineService` 上的可选能力）。 */
export type OwnerCapability =
	"takeOverConversation" | "peekElsewhereQuestion" | "answerElsewhereQuestion" | "navigateQuestion";

export type OwnerRoute =
	| { kind: "ok"; holder: EngineHolder }
	/** 谁的 runtime 都没有这条会话（对方刚关、断连宽限期已过）。 */
	| { kind: "no-owner" }
	/** 持有者引擎实现了这套 runtime，但没实现这个跨客户端能力。 */
	| { kind: "unsupported"; holder: EngineHolder }
	/** 持有者引擎里有来源、但目标页没有挂载这个引擎（未安装 / 非 broker 连接）。 */
	| { kind: "target-detached"; holder: EngineHolder };

/**
 * 按客户端 id 找持有它的引擎实例。
 *
 * 注意：**一个客户端同时挂在多台引擎上**（broker 给每条连接挂全套引擎，各有一份席位），
 * 所以「谁持有这个 clientId」通常有好几个答案。给了 `convId` 时先精确找「握着这条对话的那台引擎」——
 * 那才是真持有者；找不到再退回「第一个有这个客户端的引擎」（该账号还在、只是这条对话没了）。
 */
export function findEngineHoldingClient(
	holders: readonly EngineHolder[],
	clientId: string,
	convId?: string,
): EngineHolder | undefined {
	if (!clientId) return undefined;
	if (convId) {
		for (const holder of holders) {
			try {
				if (holder.service.holdsConversation?.(clientId, convId)) return holder;
			} catch {}
		}
	}
	for (const holder of holders) {
		try {
			if (holder.service.get(clientId)) return holder;
		} catch {}
	}
	return undefined;
}

/**
 * 把「以别人的会话为对象」的操作路由到持有者引擎：
 * 先按 `ownerId` + `convId` 找真持有者，再确认该引擎有这个能力、且目标页也挂在这个引擎上（否则搬不过去）。
 */
export function resolveOwnerRoute(
	holders: readonly EngineHolder[],
	ownerId: string,
	targetId: string,
	capability: OwnerCapability,
	convId?: string,
): OwnerRoute {
	const holder = findEngineHoldingClient(holders, ownerId, convId);
	if (!holder) return { kind: "no-owner" };
	if (typeof holder.service[capability] !== "function") return { kind: "unsupported", holder };
	if (targetId !== ownerId && !findEngineHoldingClient([holder], targetId)) {
		return { kind: "target-detached", holder };
	}
	return { kind: "ok", holder };
}

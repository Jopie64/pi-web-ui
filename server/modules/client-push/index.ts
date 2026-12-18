/**
 * 向所有已连接客户端广播（提示 / 通知 / 调度任务）。
 *
 * 单源：背压上限与「只发给 OPEN 且未堵塞的 socket」的规则都在这里，别在调用处再抄一遍循环。
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。
 */
import { WebSocket } from "ws";

export interface PushClient {
	readyState: number;
	bufferedAmount: number;
	send(data: string): void;
}

export interface ClientPush {
	notice(level: "info" | "warning" | "error", text: string, textEn: string): void;
	notifications(snap: { items: unknown[]; unreadCount: number }): void;
	schedulerTasks(tasks: unknown[]): void;
}

export function createClientPush(deps: { clients: () => Iterable<PushClient>; maxBytes: number }): ClientPush {
	function broadcast(payload: string): void {
		for (const client of deps.clients()) {
			// CONNECTING 的 socket 发不出去，CLOSING/CLOSED 更不用试。
			if (client.readyState !== WebSocket.OPEN) continue;
			// 背压：慢客户端宁可丢这一帧，也不让内核内存跟着涨。
			if (client.bufferedAmount > deps.maxBytes) continue;
			try {
				client.send(payload);
			} catch {}
		}
	}
	return {
		notice(level, text, textEn) {
			broadcast(JSON.stringify({ type: "notice", level, text, textEn }));
		},
		notifications(snap) {
			broadcast(JSON.stringify({ type: "notifications", items: snap.items, unreadCount: snap.unreadCount }));
		},
		schedulerTasks(tasks) {
			broadcast(JSON.stringify({ type: "scheduler_tasks", tasks }));
		},
	};
}

/**
 * 房间对话停止、删除、注意力请求与对话列表/历史查询 HTTP 路由（从 `server/device-center/hub.ts` 拆出）。
 */
import { randomUUID } from "node:crypto";
import type { Express, Request } from "express";
import type { IncomingMessage } from "node:http";
import { assertNoApplyingIntegration } from "./delivery-authority.js";
import type { createGroupEvents } from "./group-events.js";
import { fail } from "./http-error.js";
import {
	conversationHasAuditRecords,
	conversationPage,
	conversationStale,
	conversationStatus,
	dropConversationRecords,
} from "./hub-conversations.js";
import { deliveryHistory, deliverySummary } from "./hub-deliveries.js";
import { DeviceHubStore, taskPending, type HubState } from "./store.js";
import {
	hasTaskLease,
	recordTaskOutcome,
	settleTaskDependencies,
	type TaskSettlementContext,
} from "./task-settlement.js";

function text(value: unknown, max = 16384): string {
	return typeof value === "string" ? value.slice(0, max) : "";
}

export interface HubConversationRoutesDeps {
	app: Express;
	store: DeviceHubStore;
	agents: WeakMap<IncomingMessage, { device: { id: string }; account: { id: string; username: string } }>;
	account: (req: Request) => { id: string; username: string };
	ownBot: (req: Request, state: HubState) => { id: string } | undefined;
	groupEvents: ReturnType<typeof createGroupEvents>;
	settlementContext: () => TaskSettlementContext;
	publishSettlementEffects: (settlement: ReturnType<typeof settleTaskDependencies>) => Promise<void>;
	hasDeliveredTask: (taskId: string) => boolean;
	cancelDeviceTask: (
		deviceId: string,
		taskId: string,
		attemptId: string | undefined,
	) => Promise<{ stopped: boolean }> | undefined;
	releaseLocksAndWake: (roomId: string, taskId: string) => Promise<void>;
}

export function mountHubConversationRoutes(deps: HubConversationRoutesDeps): void {
	const {
		app,
		store,
		agents,
		account,
		ownBot,
		groupEvents,
		settlementContext,
		publishSettlementEffects,
		hasDeliveredTask,
		cancelDeviceTask,
		releaseLocksAndWake,
	} = deps;

	app.post("/api/rooms/:id/conversations/:conversationId/stop", async (req, res) => {
		const owner = account(req);
		const pending = await store.transact((draft) => {
			const conversation = draft.conversations.find(
				(c) => c.id === req.params.conversationId && c.roomId === req.params.id && c.accountId === owner.id,
			);
			const room = draft.rooms.find((r) => r.id === req.params.id && r.accountId === owner.id);
			if (!conversation || !room) fail(404, "Conversation missing");
			assertNoApplyingIntegration(draft, owner.id, room.id);
			const source = ownBot(req, draft);
			if (source && (!room.botIds.includes(source.id) || conversation.botId !== source.id))
				fail(403, "Bot may stop only its own conversation");
			conversation.closed = true;
			conversation.closedReason = "stopped";
			const tasks = draft.tasks.filter(
				(t) =>
					t.conversationId === conversation.id &&
					(taskPending(t) || (!t.outcomeFingerprint && t.recoveryUntil !== undefined)),
			);
			const notices = [];
			for (const task of tasks) {
				task.cancelRequested = true;
				if (
					(task.status === "queued" || task.status === "waiting") &&
					!hasTaskLease(task) &&
					!hasDeliveredTask(task.id)
				) {
					task.stopConfirmed = true;
					const notice = recordTaskOutcome(
						draft,
						task,
						{ status: "interrupted", report: "Conversation stopped before delivery." },
						settlementContext(),
					);
					if (notice) notices.push(notice);
				}
			}
			const settlement = settleTaskDependencies(draft, settlementContext());
			settlement.settledWakes.unshift(...notices);
			return { tasks, settlement };
		});
		await publishSettlementEffects(pending.settlement);
		for (const task of pending.tasks) {
			if (task.stopConfirmed) continue;
			const confirmed = await cancelDeviceTask(task.deviceId, task.id, task.attemptId)?.catch(() => ({
				stopped: false,
			}));
			if (!confirmed?.stopped) continue;
			const settlement = await store.transact((draft) => {
				const current = draft.tasks.find((t) => t.id === task.id && t.attemptId === task.attemptId);
				if (!current) return;
				current.stopConfirmed = true;
				const notice = recordTaskOutcome(
					draft,
					current,
					{ status: "interrupted", report: "Conversation stopped." },
					settlementContext(),
				);
				const result = settleTaskDependencies(draft, settlementContext());
				if (notice) result.settledWakes.unshift(notice);
				return result;
			});
			if (settlement) await publishSettlementEffects(settlement);
			await releaseLocksAndWake(String(req.params.id), task.id);
		}
		const remaining = store
			.snapshot()
			.tasks.filter((t) => t.conversationId === req.params.conversationId && taskPending(t));
		res.json({ stopped: remaining.length === 0, pending: remaining.length });
	});

	app.post("/api/rooms/:id/conversations/:conversationId/delete", async (req, res) => {
		const owner = account(req);
		if (agents.has(req)) fail(403, "Conversation deletion requires a user session");
		const result = await store.transact((draft) => {
			const room = draft.rooms.find((r) => r.id === req.params.id && r.accountId === owner.id);
			const conversation = draft.conversations.find(
				(c) => c.id === req.params.conversationId && c.roomId === req.params.id && c.accountId === owner.id,
			);
			if (!room || !conversation) fail(404, "Conversation missing");
			assertNoApplyingIntegration(draft, owner.id, room.id);
			if (draft.tasks.some((t) => t.conversationId === conversation.id && taskPending(t)))
				throw Object.assign(new Error("Stop the conversation before deleting it"), {
					status: 409,
					code: "ACTIVE_TASKS",
				});
			if (conversationHasAuditRecords(draft, conversation.id))
				fail(409, "Conversation has delivery history; audit records are retained");
			dropConversationRecords(draft, conversation.id);
			return { deleted: true };
		});
		groupEvents.invalidate(String(req.params.id));
		res.json(result);
	});

	app.post("/api/rooms/:id/conversations/:conversationId/attention", async (req, res) => {
		const owner = account(req);
		const question = text(req.body?.question, 2000);
		const kind = req.body?.kind;
		if (kind !== "answer" && kind !== "decision") fail(400, "Invalid attention kind");
		const parentTaskId = text(req.body?.parentTaskId, 128);
		const result = await store.transact((draft) => {
			const source = ownBot(req, draft);
			if (!source) fail(403, "Bot authentication required");
			const room = draft.rooms.find((r) => r.id === req.params.id && r.accountId === owner.id);
			const conversation = draft.conversations.find(
				(c) => c.id === req.params.conversationId && c.roomId === room?.id && c.accountId === owner.id,
			);
			const task = draft.tasks.find(
				(t) =>
					t.id === parentTaskId &&
					t.conversationId === conversation?.id &&
					t.botId === source.id &&
					t.status === "running" &&
					!t.cancelRequested,
			);
			if (
				!room ||
				!room.botIds.includes(source.id) ||
				!conversation ||
				conversation.closed ||
				conversation.botId !== source.id ||
				!task ||
				conversation.latestTaskId !== task.id
			)
				fail(409, "Attention requires the current running Bot task");
			if (conversation.attention) {
				if (
					conversation.attention.taskId === task.id &&
					conversation.attention.question === question &&
					conversation.attention.kind === kind
				)
					return conversation.attention;
				fail(409, "An unanswered question already exists");
			}
			conversation.attention = { id: randomUUID(), taskId: task.id, kind, question, createdAt: Date.now() };
			return conversation.attention;
		});
		res.json({ attention: result });
	});

	app.get(["/api/rooms/:id/conversations", "/api/rooms/:id/conversations/:conversationId"], (req, res) => {
		const state = store.snapshot();
		const room = state.rooms.find((r) => r.id === req.params.id && r.accountId === account(req).id);
		const agent = agents.get(req);
		if (
			!room ||
			(agent &&
				!state.bots.some(
					(b) =>
						b.id === req.query.sourceBotId &&
						b.deviceId === agent.device.id &&
						b.accountId === room.accountId &&
						b.enabled &&
						room.botIds.includes(b.id),
				))
		)
			fail(404, "Room missing");
		const conversations = state.conversations
			.filter((c) => c.roomId === room.id && c.accountId === room.accountId)
			.sort((a, b) => b.updatedAt - a.updatedAt)
			.map((c) => ({
				...c,
				status: conversationStatus(state, c),
				stale: conversationStale(state, c),
				...deliverySummary(state, c.id, !req.params.conversationId),
			}));
		if (!req.params.conversationId) return res.json({ conversations });
		const conversation = conversations.find((c) => c.id === req.params.conversationId);
		if (!conversation) fail(404, "Conversation missing");
		if (req.query.before !== undefined && typeof req.query.before !== "string")
			fail(400, "Invalid conversation cursor");
		res.json({
			conversation,
			...conversationPage(state, conversation.id, req.query.before as string | undefined),
			...deliveryHistory(state, conversation.id),
		});
	});
}

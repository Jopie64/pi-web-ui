/**
 * 房间任务查询、计划审批、飞行中转向、日志与报告 HTTP 路由（从 `server/device-center/hub.ts` 拆出）。
 */
import { randomUUID } from "node:crypto";
import type { Express, Request } from "express";
import type { IncomingMessage } from "node:http";
import type { createGroupEvents } from "./group-events.js";
import { atomicApproveGroupPlan } from "./group-plan-guard.js";
import { fail } from "./http-error.js";
import { advanceConversationTask, recordConversationTurn } from "./hub-conversations.js";
import { mergeTaskReportMetadata } from "./report-metadata.js";
import { DeviceHubStore, hashSecret, type HubState, type HubTask } from "./store.js";
import type { createTaskJournalManager } from "./task-journal.js";
import { validateTaskPlan } from "./task-plan.js";
import { MAX_TASK_FULL_REPORT_BYTES, type createTaskReportStore } from "./task-report.js";

function text(value: unknown, max = 16384): string {
	return typeof value === "string" ? value.slice(0, max) : "";
}

export interface HubTaskRoutesDeps {
	app: Express;
	store: DeviceHubStore;
	agents: WeakMap<IncomingMessage, { device: { id: string }; account: { id: string; username: string } }>;
	users: WeakMap<IncomingMessage, { device: { id: string; name: string }; account: { id: string; username: string } }>;
	account: (req: Request) => { id: string; username: string };
	validBot: (state: HubState, id: string, accountId: string) => { revision?: number } | undefined;
	groupEvents: ReturnType<typeof createGroupEvents>;
	taskJournalManager: ReturnType<typeof createTaskJournalManager>;
	taskReportStore: ReturnType<typeof createTaskReportStore>;
	drainConversation: (conversationId?: string) => Promise<void>;
	steerTask: (
		deviceId: string,
		taskId: string,
		attemptId: string | undefined,
		instruction: string,
	) => Promise<{ steered: boolean }> | undefined;
}

export function mountHubTaskRoutes(deps: HubTaskRoutesDeps): void {
	const {
		app,
		store,
		agents,
		users,
		account,
		validBot,
		groupEvents,
		taskJournalManager,
		taskReportStore,
		drainConversation,
		steerTask,
	} = deps;

	app.get("/api/rooms/:id/tasks/:taskId", (req, res) => {
		const acc = account(req);
		const state = store.snapshot();
		const room = state.rooms.find((r) => r.id === req.params.id && r.accountId === acc.id);
		if (!room) fail(404, "Room missing");
		const task = state.tasks.find((t) => t.id === req.params.taskId && t.roomId === room.id && t.accountId === acc.id);
		if (!task) fail(404, "Task missing");

		const bot = state.bots.find((b) => b.id === task.botId && b.accountId === acc.id);
		const device = state.devices.find((d) => d.id === task.deviceId && d.accountId === acc.id);
		const reportMeta = mergeTaskReportMetadata(
			task,
			taskReportStore.getReportMeta(task.id, task.attemptId, acc.id, room.id),
		);

		const interactions = (state as any).interactions
			? (state as any).interactions.filter((i: any) => i.taskId === task.id)
			: [];
		const deliveries = state.deliveries.filter(
			(d) =>
				d.accountId === acc.id &&
				d.roomId === room.id &&
				(d.taskId === task.id || d.artifactRef?.artifactTaskId === task.id),
		);

		res.json({
			task: {
				id: task.id,
				roomId: task.roomId,
				accountId: task.accountId,
				deviceId: task.deviceId,
				botId: task.botId,
				botName: bot?.name,
				deviceName: device?.name,
				text: task.text,
				status: task.status,
				createdAt: task.createdAt,
				updatedAt: task.updatedAt,
				attemptId: task.attemptId,
				parentTaskId: task.parentTaskId,
				conversationId: task.conversationId,
				report: task.report,
				...(task.attenuatedTools ? { attenuatedTools: task.attenuatedTools } : {}),
				...(task.executionMode ? { executionMode: task.executionMode } : {}),
				...(task.contract ? { contract: task.contract } : {}),
				...(task.contextManifest ? { contextManifest: task.contextManifest } : {}),
				...(task.artifact ? { artifact: task.artifact } : {}),
				...(task.executionCompleted !== undefined ? { executionCompleted: task.executionCompleted } : {}),
				...(task.artifactProduced !== undefined ? { artifactProduced: task.artifactProduced } : {}),
			},
			reportMeta,
			interactionCount: interactions.length,
			interactions: interactions.map((i: any) => ({
				id: i.id,
				kind: i.kind,
				question: i.question,
				resolved: !!i.decision || !!i.cancelled,
				decision: i.decision,
			})),
			journalUnavailable: groupEvents.isJournalUnavailable(task.id, task.attemptId),
			deliveries: deliveries.map((d) => ({
				id: d.id,
				commit: d.commit,
				artifactRef: d.artifactRef,
				branch: d.branch,
				summary: d.summary,
				reportedCheckCount: d.checks.length,
				passed: d.checks.length > 0 && d.checks.every((c) => c.status === "passed"),
			})),
		});
	});

	app.post("/api/rooms/:id/tasks/:taskId/approve-plan", async (req, res) => {
		const acc = account(req);
		if (agents.has(req)) {
			fail(403, "Plan approval is restricted to human users; Bots cannot self-approve");
		}
		const user = users.get(req)?.device;
		const approverName = user ? `${acc.username} · ${user.name}` : acc.username;
		const { plan, nextTask } = await store.transact((draft) => {
			const room = draft.rooms.find((r) => r.id === req.params.id && r.accountId === acc.id);
			if (!room) fail(404, "Room missing");
			const task = draft.tasks.find(
				(t) => t.id === req.params.taskId && t.roomId === room.id && t.accountId === acc.id,
			);
			if (!task) fail(404, "Task missing");
			if (!task.planOnly || !task.plan) fail(400, "Task does not have a plan to approve");
			if (task.status !== "completed" || task.cancelRequested) fail(409, "Planning task must finish before approval");
			if (!validateTaskPlan(task.plan)) fail(409, "Plan steps are invalid");
			if (validBot(draft, task.botId, acc.id)?.revision !== task.botRevision)
				fail(409, "Plan Bot configuration changed");
			if (!room.botIds.includes(task.botId)) fail(409, "Plan Bot is no longer a room member");
			const result = atomicApproveGroupPlan(task.plan, approverName);
			if (!result.ok) fail(409, result.error);
			task.plan = result.plan;
			task.updatedAt = Date.now();

			const conversation = task.conversationId
				? draft.conversations.find(
						(c) => c.id === task.conversationId && c.roomId === room.id && c.accountId === acc.id,
					)
				: undefined;
			if (!conversation || conversation.closed) fail(409, "Plan conversation unavailable");
			if ((task.dispatchDepth ?? 0) + 1 > 8) fail(409, "Dispatch depth exhausted");
			const root = draft.tasks.find((t) => t.id === (task.rootTaskId ?? task.id));
			if (!root) fail(409, "Dispatch root expired");
			if (root) {
				if ((root.dispatchCount ?? 0) >= 16) fail(409, "Dispatch budget exhausted");
				root.dispatchCount = (root.dispatchCount ?? 0) + 1;
			}
			const now = Date.now();
			const nextTaskId = randomUUID();
			const nextAttemptId = randomUUID();
			const nextTask: HubTask = {
				id: nextTaskId,
				rootTaskId: task.rootTaskId ?? task.id,
				parentTaskId: task.id,
				dispatchDepth: (task.dispatchDepth ?? 0) + 1,
				attemptId: nextAttemptId,
				roomId: room.id,
				accountId: acc.id,
				botId: task.botId,
				deviceId: task.deviceId,
				botRevision: task.botRevision,
				text: `Approved plan for: ${task.text}\n\n${task.plan.steps.map((step) => `${step.id}. ${step.content}`).join("\n")}\n\nBegin execution of these approved steps.`,
				status: "queued",
				createdAt: now,
				updatedAt: now,
				planOnly: false,
				resume: Boolean(conversation),
				...(conversation ? { conversationId: conversation.id } : {}),
				...(task.sourceBotId ? { sourceBotId: task.sourceBotId } : {}),
				...(task.attenuatedTools ? { attenuatedTools: [...task.attenuatedTools] } : {}),
				...(task.queuePriority === undefined ? {} : { queuePriority: task.queuePriority }),
				...(task.origin === undefined ? {} : { origin: task.origin }),
			};

			draft.tasks.push(nextTask);
			if (conversation) {
				advanceConversationTask(draft, conversation, nextTask);
				conversation.updatedAt = now;
			}
			const idempotencyKey = randomUUID();
			const fingerprint = hashSecret(`approve-plan:${task.id}:${nextTaskId}:${now}`);
			recordConversationTurn(draft, nextTask, idempotencyKey, fingerprint);

			const message = {
				id: randomUUID(),
				roomId: room.id,
				accountId: acc.id,
				text: `Approved plan for task ${task.id}. Beginning execution.`,
				sender: {
					type: "human" as const,
					id: acc.id,
					name: approverName,
					...(user ? { sourceDeviceId: user.id } : {}),
				},
				createdAt: now,
				taskIds: [nextTaskId],
				targetBotIds: [task.botId],
				...(conversation ? { conversationId: conversation.id, conversationIds: [conversation.id] } : {}),
			};
			draft.messages.push(message);

			return { plan: task.plan, nextTask };
		});
		res.json({ ok: true, plan, nextTaskId: nextTask.id });
		void drainConversation(nextTask.conversationId).catch(() => {});
	});

	app.post("/api/rooms/:id/tasks/:taskId/steer", async (req, res) => {
		const acc = account(req);
		const roomId = String(req.params.id);
		const taskId = String(req.params.taskId);
		const instruction = text(req.body?.text);
		if (!instruction) fail(400, "Steering instruction required");
		const snapshot = store.snapshot();
		const room = snapshot.rooms.find((r) => r.id === roomId && r.accountId === acc.id);
		if (!room) fail(404, "Room missing");
		const task = snapshot.tasks.find((t) => t.id === taskId && t.roomId === roomId && t.accountId === acc.id);
		if (!task) fail(404, "Task missing");
		if (task.status !== "running") fail(409, "Steering is only allowed on running tasks");

		await taskJournalManager
			.append(
				task.id,
				{
					botId: task.botId,
					attemptId: task.attemptId,
					type: "progress",
					phase: "running",
					summary: `In-flight steering: ${instruction.slice(0, 100)}`,
					output: instruction,
				},
				{ roomId: task.roomId, accountId: task.accountId },
			)
			.catch(() => {});

		await store.transact((draft) => {
			draft.messages.push({
				id: randomUUID(),
				roomId,
				accountId: acc.id,
				text: `🕹️ **[飞行中即时转向 / In-flight Steering]** @${task.botId}:\n> ${instruction}`,
				sender: { type: "human", id: acc.id, name: acc.username },
				createdAt: Date.now(),
				taskIds: [task.id],
			});
		});

		let steered = false;
		const call = steerTask(task.deviceId, task.id, task.attemptId, instruction);
		if (call) {
			const relayResult = await call.catch(() => ({ steered: false }));
			steered = relayResult.steered;
		}
		res.json({ success: true, taskId: task.id, steered });
	});

	app.get("/api/rooms/:id/tasks/:taskId/journal", async (req, res) => {
		const acc = account(req);
		const state = store.snapshot();
		const room = state.rooms.find((r) => r.id === req.params.id && r.accountId === acc.id);
		if (!room) fail(404, "Room missing");
		const task = state.tasks.find((t) => t.id === req.params.taskId && t.roomId === room.id && t.accountId === acc.id);
		if (!task) fail(404, "Task missing");

		const cursor = typeof req.query.cursor === "string" ? req.query.cursor : undefined;
		const limit = typeof req.query.limit === "string" ? parseInt(req.query.limit, 10) : undefined;
		const direction = req.query.direction === "backward" ? "backward" : "forward";

		const page = await taskJournalManager.getPage(task.id, acc.id, room.id, { cursor, limit, direction });
		if (!page)
			return res.json({
				taskId: task.id,
				items: [],
				hasMore: false,
				totalEvents: 0,
				truncated: false,
				droppedCount: 0,
				journalUnavailable: groupEvents.isJournalUnavailable(task.id, task.attemptId),
			});
		res.json(page);
	});

	app.get("/api/rooms/:id/tasks/:taskId/report", (req, res) => {
		const acc = account(req);
		const state = store.snapshot();
		const room = state.rooms.find((r) => r.id === req.params.id && r.accountId === acc.id);
		if (!room) fail(404, "Room missing");
		const task = state.tasks.find((t) => t.id === req.params.taskId && t.roomId === room.id && t.accountId === acc.id);
		if (!task) fail(404, "Task missing");

		const offset = typeof req.query.offset === "string" ? parseInt(req.query.offset, 10) : undefined;
		const limit = typeof req.query.limit === "string" ? parseInt(req.query.limit, 10) : undefined;
		const chunkIndex = typeof req.query.chunkIndex === "string" ? parseInt(req.query.chunkIndex, 10) : undefined;

		if (chunkIndex !== undefined && Number.isSafeInteger(chunkIndex)) {
			const chunkData = taskReportStore.getReportChunk(task.id, task.attemptId, acc.id, room.id, chunkIndex);
			if (!chunkData) fail(404, "Report chunk missing");
			return res.json({ ...chunkData, meta: mergeTaskReportMetadata(task, chunkData.meta) });
		}

		const reportData = taskReportStore.getReport(task.id, task.attemptId, acc.id, room.id, { offset, limit });
		if (!reportData) return res.json({ meta: mergeTaskReportMetadata(task, null) });
		res.json({ ...reportData, meta: mergeTaskReportMetadata(task, reportData.meta) });
	});

	app.post("/api/rooms/:id/tasks/:taskId/report", async (req, res) => {
		const agent = agents.get(req);
		if (!agent) fail(403, "Agent authentication required for report upload");
		const state = store.snapshot();
		const room = state.rooms.find((r) => r.id === req.params.id && r.accountId === agent.account.id);
		if (!room) fail(404, "Room missing");
		const task = state.tasks.find(
			(t) => t.id === req.params.taskId && t.roomId === room.id && t.accountId === agent.account.id,
		);
		if (!task) fail(404, "Task missing");

		if (task.deviceId !== agent.device.id) fail(403, "Only assigned execution device may upload reports");
		const body = req.body ?? {};
		if (body.taskId !== task.id || body.attemptId !== task.attemptId) fail(409, "Attempt mismatch");
		if (body.botId !== task.botId) fail(409, "Bot mismatch");
		if (!Number.isSafeInteger(body.totalBytes) || body.totalBytes < 0 || body.totalBytes > MAX_TASK_FULL_REPORT_BYTES)
			fail(413, "Full report exceeds 4 MiB quota");
		if (typeof body.fullSha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.fullSha256))
			fail(400, "Missing full report hash");

		const bot = state.bots.find(
			(b) => b.id === task.botId && b.accountId === agent.account.id && b.deviceId === agent.device.id,
		);
		if (!bot || !bot.enabled || bot.revision !== task.botRevision) fail(409, "Bot revision changed");

		if (typeof body.text !== "string") fail(400, "Missing report text");
		const chunkIndex = typeof body.chunkIndex === "number" ? body.chunkIndex : 0;
		const totalChunks = typeof body.totalChunks === "number" ? body.totalChunks : 1;

		try {
			const meta = await taskReportStore.appendReportChunk(
				{
					taskId: task.id,
					attemptId: task.attemptId,
					chunkIndex,
					totalChunks,
					text: body.text,
					sha256: typeof body.sha256 === "string" ? body.sha256 : undefined,
					fullSha256: body.fullSha256,
					totalBytes: body.totalBytes,
					isFinal: !!body.isFinal,
				},
				room.id,
				agent.account.id,
			);
			if (meta.complete && (meta.sha256 !== body.fullSha256 || meta.totalBytes !== body.totalBytes))
				fail(409, "Assembled full report integrity mismatch");
			await store.transact((draft) => {
				const current = draft.tasks.find((entry) => entry.id === task.id && entry.attemptId === task.attemptId);
				if (!current) fail(409, "Report attempt no longer exists");
				current.reportMetadata = {
					sha256: meta.complete ? meta.sha256 : body.fullSha256,
					totalBytes: body.totalBytes,
					missing: false,
					rejected: false,
					uploadPending: !meta.complete,
					...(!meta.complete ? { publicError: "report_upload_pending" as const } : {}),
				};
			});
			res.json({ meta: { ...meta, uploadPending: !meta.complete, missing: false } });
		} catch (cause: any) {
			if (cause?.name === "TaskReportQuotaError") {
				fail(413, cause.message);
			} else if (cause?.name === "TaskReportConflictError") {
				fail(409, cause.message);
			} else {
				fail(400, cause?.message ?? "Invalid report chunk");
			}
		}
	});
}

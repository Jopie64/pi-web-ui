/**
 * 交付物集成（integrations）与任务状态/证据查询 HTTP 路由（从 `server/device-center/hub.ts` 拆出）。
 */
import { createHash } from "node:crypto";
import type { Express, Request } from "express";
import type { IncomingMessage } from "node:http";
import { artifactRefsMatch } from "../../shared/delivery-subject.js";
import type { DeviceTaskUpdateRequest } from "../../shared/protocol.js";
import { deriveArtifactSubject } from "./delivery-authority.js";
import { fail } from "./http-error.js";
import {
	hubCancelIntegration,
	hubConfirmIntegration,
	hubPrepareIntegration,
	hubReconcileIntegration,
	hubResumeIntegration,
	hubVerifyIntegration,
	listIntegrations,
} from "./hub-integration.js";
import type { DeviceHubStore, HubState } from "./store.js";
import type { createTaskReportStore } from "./task-report.js";
import { buildDeterministicTaskSummary, queryTaskReportChunk, type TaskReportEvidence } from "./task-state.js";
import { canonicalizeJson, validateWorkContract } from "./work-contract.js";

function text(value: unknown, max = 16384): string {
	return typeof value === "string" ? value.slice(0, max) : "";
}

export interface HubIntegrationRoutesDeps {
	app: Express;
	store: DeviceHubStore;
	agents: WeakMap<IncomingMessage, { device: { id: string }; account: { id: string; username: string } }>;
	account: (req: Request) => { id: string; username: string };
	ownBot: (req: Request, state: HubState) => { id: string; accountId: string; deviceId: string } | undefined;
	taskReportStore: ReturnType<typeof createTaskReportStore>;
	callDeviceCommand?: (
		deviceId: string,
		action: string,
		payload: unknown,
		opts?: { signal?: AbortSignal },
	) => Promise<any>;
}

export function mountHubIntegrationRoutes(deps: HubIntegrationRoutesDeps): void {
	const { app, store, agents, account, ownBot, taskReportStore, callDeviceCommand } = deps;

	const requireDriver = () => {
		if (!callDeviceCommand) fail(503, "Device relay unavailable");
		return { callDeviceCommand };
	};

	app.get("/api/rooms/:id/conversations/:conversationId/integrations", (req, res) => {
		const owner = account(req);
		const snapshot = store.snapshot();
		const conversation = snapshot.conversations.find(
			(c) => c.id === req.params.conversationId && c.roomId === req.params.id && c.accountId === owner.id,
		);
		if (!conversation) fail(404, "Conversation missing");
		res.json({
			integrations: listIntegrations(snapshot, req.params.conversationId as string),
			canResumePublication: !agents.has(req) && conversation.accountId === owner.id,
		});
	});

	app.post("/api/rooms/:id/conversations/:conversationId/integrations", async (req, res) => {
		const owner = account(req);
		const actor = { accountId: owner.id, bot: ownBot(req, store.snapshot()) as any };
		const result = await hubPrepareIntegration(
			store,
			req.params.id as string,
			req.params.conversationId as string,
			actor,
			req.body ?? {},
			requireDriver(),
		);
		res.json({ integration: result });
	});

	app.post("/api/rooms/:id/conversations/:conversationId/integrations/:integrationId/verify", async (req, res) => {
		const owner = account(req);
		const actor = { accountId: owner.id, bot: ownBot(req, store.snapshot()) as any };
		const result = await hubVerifyIntegration(
			store,
			req.params.id as string,
			req.params.conversationId as string,
			req.params.integrationId as string,
			actor,
			req.body ?? {},
			requireDriver(),
		);
		res.json({ integration: result });
	});

	app.post("/api/rooms/:id/conversations/:conversationId/integrations/:integrationId/apply", async (req, res) => {
		const owner = account(req);
		const actor = { accountId: owner.id, bot: ownBot(req, store.snapshot()) as any };
		const result = await hubConfirmIntegration(
			store,
			req.params.id as string,
			req.params.conversationId as string,
			req.params.integrationId as string,
			actor,
			req.body ?? {},
			requireDriver(),
		);
		res.json({ integration: result });
	});

	app.post("/api/rooms/:id/conversations/:conversationId/integrations/:integrationId/reconcile", async (req, res) => {
		const owner = account(req);
		const agent = agents.get(req);
		const actor = {
			accountId: owner.id,
			...(agent
				? { originalBot: { id: req.body?.sourceBotId, accountId: agent.account.id, deviceId: agent.device.id } }
				: {}),
		};
		if (agent && (typeof actor.originalBot?.id !== "string" || !actor.originalBot.id))
			fail(403, "Source Bot access denied");
		const result = await hubReconcileIntegration(
			store,
			req.params.id as string,
			req.params.conversationId as string,
			actor,
			req.params.integrationId as string,
			requireDriver(),
		);
		res.json({ integration: result });
	});

	app.post("/api/rooms/:id/conversations/:conversationId/integrations/:integrationId/resume", async (req, res) => {
		const owner = account(req);
		if (agents.has(req)) fail(403, "Publication resume requires a human account owner");
		const input = req.body;
		if (
			!input ||
			[input.intentId, input.intentDigest, input.candidateSha].some((value) => typeof value !== "string" || !value)
		)
			fail(400, "Exact publication intent and candidate required");
		const result = await hubResumeIntegration(
			store,
			req.params.id as string,
			req.params.conversationId as string,
			{ accountId: owner.id },
			req.params.integrationId as string,
			{ intentId: input.intentId, intentDigest: input.intentDigest, candidateSha: input.candidateSha },
			requireDriver(),
		);
		res.json({ integration: result });
	});

	app.post("/api/rooms/:id/conversations/:conversationId/integrations/:integrationId/cancel", async (req, res) => {
		const owner = account(req);
		const actor = { accountId: owner.id, bot: ownBot(req, store.snapshot()) as any };
		const result = await hubCancelIntegration(
			store,
			req.params.id as string,
			req.params.conversationId as string,
			req.params.integrationId as string,
			actor,
			requireDriver(),
		);
		res.json({ integration: result });
	});

	app.get("/api/rooms/:id/conversations/:conversationId/task-state", (req, res) => {
		const state = store.snapshot();
		const owner = account(req);
		const room = state.rooms.find((entry) => entry.id === req.params.id && entry.accountId === owner.id);
		const agent = agents.get(req);
		if (
			!room ||
			(agent &&
				!state.bots.some(
					(bot) =>
						bot.id === req.query.sourceBotId &&
						bot.deviceId === agent.device.id &&
						bot.accountId === owner.id &&
						bot.enabled &&
						room.botIds.includes(bot.id),
				))
		)
			fail(404, "Room missing");
		const conversation = state.conversations.find(
			(entry) => entry.id === req.params.conversationId && entry.roomId === room.id && entry.accountId === owner.id,
		);
		if (!conversation) fail(404, "Conversation missing");

		const allowedQueries = ["sourceBotId", "beforeSequence", "summaryOnly"];
		for (const q of Object.keys(req.query)) {
			if (!allowedQueries.includes(q)) fail(400, `Unknown query parameter: ${q}`);
		}
		let events = conversation.events ?? [];
		if (req.query.beforeSequence !== undefined) {
			const seq = Number(req.query.beforeSequence);
			if (!Number.isSafeInteger(seq) || seq < 0) fail(400, "Invalid beforeSequence");
			events = events.filter((e) => e.sequence < seq);
		}
		if (req.query.summaryOnly !== undefined && !["true", "false"].includes(String(req.query.summaryOnly))) {
			fail(400, "Invalid summaryOnly parameter");
		}
		const summary = conversation.taskState ? buildDeterministicTaskSummary(conversation.taskState) : undefined;
		if (req.query.summaryOnly === "true") {
			res.json({ summary, taskState: conversation.taskState });
			return;
		}
		res.json({ taskState: conversation.taskState, events, ...(summary ? { summary } : {}) });
	});

	app.get("/api/rooms/:id/conversations/:conversationId/evidence", (req, res) => {
		const state = store.snapshot();
		const owner = account(req);
		const room = state.rooms.find((entry) => entry.id === req.params.id && entry.accountId === owner.id);
		const agent = agents.get(req);
		if (
			!room ||
			(agent &&
				!state.bots.some(
					(bot) =>
						bot.id === req.query.sourceBotId &&
						bot.deviceId === agent.device.id &&
						bot.accountId === owner.id &&
						bot.enabled &&
						room.botIds.includes(bot.id),
				))
		)
			fail(404, "Room missing");
		const conversation = state.conversations.find(
			(entry) => entry.id === req.params.conversationId && entry.roomId === room.id && entry.accountId === owner.id,
		);
		if (!conversation) fail(404, "Conversation missing");

		const evidenceKind = req.query.evidenceKind ?? "report";
		if (!["report", "artifact", "acceptance"].includes(evidenceKind as string)) fail(400, "Invalid evidenceKind");
		const allowedQueries = [
			"sourceBotId",
			"taskId",
			"deliveryId",
			"offset",
			"limit",
			"expectedDigest",
			"digest",
			"evidenceKind",
		];
		for (const q of Object.keys(req.query)) {
			if (!allowedQueries.includes(q)) fail(400, `Unknown query parameter: ${q}`);
			if (typeof req.query[q] !== "string") fail(400, `Invalid query parameter: ${q}`);
		}

		let offset = 0;
		if (req.query.offset !== undefined) {
			offset = Number(req.query.offset);
			if (!Number.isSafeInteger(offset) || offset < 0) fail(400, "Invalid offset");
		}
		let limit = 8192;
		if (req.query.limit !== undefined) {
			limit = Number(req.query.limit);
			if (!Number.isSafeInteger(limit) || limit < 1 || limit > (evidenceKind !== "report" ? 24 * 1024 : 65536))
				fail(400, "Invalid limit");
		}
		const expectedDigest =
			typeof req.query.expectedDigest === "string"
				? req.query.expectedDigest
				: typeof req.query.digest === "string"
					? req.query.digest
					: undefined;

		if (
			req.query.expectedDigest !== undefined &&
			req.query.digest !== undefined &&
			req.query.expectedDigest !== req.query.digest
		)
			fail(409, "Conflicting evidence digest selectors");
		const deliveryId = req.query.deliveryId === undefined ? undefined : text(req.query.deliveryId, 128).trim();
		if (deliveryId === "") fail(400, "Invalid deliveryId");
		const targetDelivery = deliveryId
			? state.deliveries.find(
					(d) =>
						d.id === deliveryId &&
						d.conversationId === conversation.id &&
						d.roomId === room.id &&
						d.accountId === owner.id,
				)
			: undefined;

		if (deliveryId && !targetDelivery) fail(404, "Delivery missing");
		const boundArtifactTaskId = evidenceKind !== "report" ? targetDelivery?.artifactRef?.artifactTaskId : undefined;
		if (evidenceKind !== "report" && targetDelivery && !boundArtifactTaskId)
			fail(409, "Delivery has no artifact subject");
		if (boundArtifactTaskId && req.query.taskId !== undefined && req.query.taskId !== boundArtifactTaskId)
			fail(409, "Task conflicts with delivery artifact subject");
		const taskId =
			boundArtifactTaskId ?? (typeof req.query.taskId === "string" ? req.query.taskId : conversation.latestTaskId);
		const targetTask = state.tasks.find(
			(t) =>
				t.id === taskId && t.conversationId === conversation.id && t.roomId === room.id && t.accountId === owner.id,
		);
		if (
			evidenceKind !== "report" &&
			targetDelivery?.artifactRef &&
			(!targetTask ||
				!artifactRefsMatch(
					targetDelivery.artifactRef,
					deriveArtifactSubject(state, targetTask, { allowSuperseded: true }),
				))
		)
			fail(409, "Delivery artifact subject changed");
		if (evidenceKind === "acceptance") {
			if (!targetTask?.contract) fail(404, "Task acceptance contract missing");
			const sealed = validateWorkContract(targetTask.contract);
			if (!sealed.valid) fail(409, "Invalid sealed acceptance contract");
			const contract = sealed.contract;
			if (expectedDigest !== undefined && expectedDigest !== contract.digest)
				fail(409, "Acceptance contract version digest mismatch");
			const bytes = Buffer.from(canonicalizeJson(contract.acceptanceCriteria ?? []), "utf8");
			if (offset > bytes.length) fail(400, "Invalid offset");
			const end = Math.min(offset + limit, bytes.length);
			res.json({
				conversationId: conversation.id,
				taskId,
				...(deliveryId ? { deliveryId } : {}),
				acceptance: {
					contractId: contract.id,
					contractRevision: contract.revision,
					contractDigest: contract.digest,
					criteriaDigest: createHash("sha256").update(bytes).digest("hex"),
					criteriaCount: (contract.acceptanceCriteria ?? []).length,
				},
				content: {
					encoding: "base64",
					data: bytes.subarray(offset, end).toString("base64"),
					offset,
					limit,
					totalBytes: bytes.length,
					nextOffset: end < bytes.length ? end : null,
					truncated: offset > 0 || end < bytes.length,
				},
			});
			return;
		}
		if (evidenceKind === "artifact") {
			if (!targetTask?.artifact) fail(404, "Task artifact missing");
			if (expectedDigest !== undefined && expectedDigest !== targetTask.artifact.digest)
				fail(409, "Artifact version digest mismatch");
			const { patchBase64, ...artifact } = targetTask.artifact;
			if (typeof patchBase64 !== "string") fail(404, "Artifact patch missing");
			const patch = Buffer.from(patchBase64, "base64");
			if (offset > patch.length) fail(400, "Invalid offset");
			const end = Math.min(offset + limit, patch.length);
			res.json({
				conversationId: conversation.id,
				taskId,
				artifact,
				content: {
					encoding: "base64",
					data: patch.subarray(offset, end).toString("base64"),
					offset,
					limit,
					totalBytes: patch.length,
					nextOffset: end < patch.length ? end : null,
					truncated: offset > 0 || end < patch.length,
				},
			});
			return;
		}
		let evidence: TaskReportEvidence | undefined;

		if (targetTask?.attemptId) {
			const reportResult = taskReportStore.getReport(targetTask.id, targetTask.attemptId, owner.id, room.id, {
				offset,
				limit,
				expectedDigest,
				revision: conversation.taskState?.revision,
			});
			if (reportResult?.versionMismatch) {
				fail(409, "Report version digest mismatch; start reading from offset 0 with new digest");
			}
			if (reportResult && reportResult.text !== undefined) {
				evidence = {
					taskId: targetTask.id,
					attemptId: targetTask.attemptId,
					revision: conversation.taskState?.revision,
					totalBytes: reportResult.meta.totalBytes,
					offset: reportResult.offset ?? offset,
					limit: reportResult.limit ?? limit,
					chunk: reportResult.text,
					hasMore: reportResult.hasMore ?? false,
					nextOffset: reportResult.nextOffset ?? null,
					isExcerpt: (reportResult.hasMore ?? false) || (reportResult.offset ?? 0) > 0,
					complete: reportResult.meta.complete,
					source: "full_report",
					reportRef: reportResult.meta.storageLocation.reportRef,
					digest: reportResult.digest ?? "",
					sha256: reportResult.sha256 ?? reportResult.meta.sha256 ?? "",
				};
			}
		}

		if (!evidence && targetTask?.report) {
			const chunk = queryTaskReportChunk(targetTask.id, targetTask.report, offset, limit, {
				attemptId: targetTask.attemptId,
				revision: conversation.taskState?.revision,
				source: "report_excerpt",
				complete: false,
			});
			if (expectedDigest && chunk.digest !== expectedDigest) {
				fail(409, "Report version digest mismatch; start reading from offset 0 with new digest");
			}
			evidence = chunk;
		}

		res.json({
			conversationId: conversation.id,
			taskId,
			...(evidence ? { evidence } : {}),
			...(targetDelivery ? { delivery: targetDelivery } : {}),
			summary: conversation.taskState ? buildDeterministicTaskSummary(conversation.taskState) : undefined,
		});
	});

	app.post("/api/rooms/:id/conversations/:conversationId/task-state", async (req, res) => {
		const owner = account(req);
		const body = req.body as DeviceTaskUpdateRequest;
		if (
			!body ||
			typeof body !== "object" ||
			Array.isArray(body) ||
			Object.keys(body).some(
				(key) =>
					![
						"sourceBotId",
						"parentTaskId",
						"expectedRevision",
						"constraints",
						"progress",
						"blockers",
						"nextSteps",
					].includes(key),
			) ||
			!Number.isSafeInteger(body.expectedRevision) ||
			body.expectedRevision < 0
		)
			fail(400, "Invalid task state update");
		const parentTaskId = text(body.parentTaskId, 128);
		const changes: Partial<Pick<DeviceTaskUpdateRequest, "constraints" | "progress" | "blockers" | "nextSteps">> = {};
		for (const key of ["constraints", "blockers", "nextSteps"] as const) {
			const value = body[key];
			if (value === undefined) continue;
			if (
				!Array.isArray(value) ||
				value.length > 20 ||
				value.some((item) => typeof item !== "string" || !item.trim() || item.length > 500)
			)
				fail(400, "Invalid task state list");
			changes[key] = [...value];
		}
		if (body.progress !== undefined) {
			if (typeof body.progress !== "string" || body.progress.length > 2000) fail(400, "Invalid progress");
			changes.progress = body.progress;
		}
		if (!Object.keys(changes).length) fail(400, "Task state update is empty");
		const conversation = await store.transact((draft) => {
			const source = ownBot(req, draft);
			if (!source) fail(403, "Bot authentication required");
			const room = draft.rooms.find((entry) => entry.id === req.params.id && entry.accountId === owner.id);
			const current = draft.conversations.find(
				(entry) => entry.id === req.params.conversationId && entry.roomId === room?.id && entry.accountId === owner.id,
			);
			const task = draft.tasks.find(
				(entry) =>
					entry.id === parentTaskId &&
					entry.conversationId === current?.id &&
					entry.botId === source.id &&
					entry.status === "running" &&
					!entry.cancelRequested,
			);
			if (
				!room ||
				!room.botIds.includes(source.id) ||
				!current ||
				current.closed ||
				current.botId !== source.id ||
				!task ||
				current.latestTaskId !== task.id ||
				!current.taskState
			)
				fail(409, "Task state update requires the current running Bot task");
			if (current.taskState.revision !== body.expectedRevision)
				fail(409, "Task state revision changed; read task_state again");
			const previous = current.taskState.reported;
			const next = {
				constraints: [],
				progress: "",
				blockers: [],
				nextSteps: [],
				...previous,
				...changes,
				taskId: task.id,
				botId: source.id,
				provenance: "bot_reported" as const,
				updatedAt: previous?.updatedAt ?? Date.now(),
			};
			if (JSON.stringify(next) !== JSON.stringify(previous)) next.updatedAt = Date.now();
			current.taskState.reported = next;
			return current;
		});
		res.json({ taskState: conversation.taskState, events: conversation.events ?? [] });
	});
}

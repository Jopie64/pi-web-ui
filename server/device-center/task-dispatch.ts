/**
 * 任务派发与结算：租约、队列、投递、事件、恢复扫描与发布协调。
 * 从 server/device-center/hub.ts 拆出；Hub 状态与存储仍归 createDeviceHub（端口 TaskDispatchContext）。
 */
import type { DeviceExecutionSettings } from "./execution-settings.js";
import type { DeviceHubStore } from "./store.js";
import { isTerminal, taskPending, type HubState, type HubTask } from "./store.js";
import type { DeviceTaskInteraction } from "../../shared/protocol.js";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type {
	DeviceTaskClaim,
	DeviceTaskClaimResult,
	DeviceTaskEventFrame,
	DeviceTaskLeaseRenew,
	DeviceTaskLeaseResult,
} from "../../shared/protocol.js";
import type { DeliveryTask, DeviceHubOptions, HubTaskEvent } from "./hub.js";
import type { LocalTaskExecutor } from "./hub.js";
import { groupTaskContext, type GroupTaskContext } from "./group-context.js";
import { fail, HttpError } from "./http-error.js";
import { RELAY_LIMITS } from "./relay.js";
import { isReportableTaskStatus } from "./task-status.js";
import { parseReportMetadata } from "./report-metadata.js";
import {
	recordTaskOutcome,
	sweepExpiredRecoveryLeases,
	rescanReadyTasksOnRecovery,
	settleTaskDependencies,
	settleTaskTerminalOutcome,
	isRecoveringTask,
	taskLeaseIdle,
	taskStartStalled,
} from "./task-settlement.js";
import { contractInputReferences, createContextManifest, validateCodeArtifactOutcome } from "./work-contract.js";
import { validateTaskPlan } from "./task-plan.js";
import { activeTaskForBot } from "./bot-queue.js";
import { createBotQueueDispatcher } from "./hub-task-queue.js";
import { dispatchGroupWebhook } from "./hub-webhooks.js";
import { reconcilePendingIntegrations } from "./hub-integration.js";
import { hasTaskLease, type TaskSettlementEffects } from "./task-settlement.js";
import type { createTaskJournalManager } from "./task-journal.js";
import type { createHubLockManager } from "./hub-locks.js";

export interface TaskDispatchContext {
	currentSettings(): DeviceExecutionSettings;
	getHistoryLimit(): number;
	store: DeviceHubStore;
	taskJournalManager: ReturnType<typeof createTaskJournalManager>;
	lockManager: ReturnType<typeof createHubLockManager>;
	validBot(state: HubState, id: string, accountId: string): HubState["bots"][number] | undefined;
	liveInteractions(roomId: string, accountId: string): DeviceTaskInteraction[];
	server: Server;
	deliveredTasks: Set<string>;
	options: DeviceHubOptions;
}

export async function createTaskDispatch(ctx: TaskDispatchContext) {
	async function releaseLocksAndWake(roomId: string, taskId: string) {
		const promoted = await ctx.lockManager.releaseLocks(roomId, taskId);
		if (promoted.length > 0) {
			await handlePromotedTasks(roomId, promoted);
		}
	}

	async function handlePromotedTasks(roomId: string, promotedTaskIds: string[]) {
		for (const taskId of promotedTaskIds) {
			const state = ctx.store.snapshot();
			const task = state.tasks.find((t) => t.id === taskId);
			if (!task) {
				await ctx.lockManager.releaseLocks(roomId, taskId);
				continue;
			}
			if (task.cancelRequested || state.conversations.find((c) => c.id === task.conversationId)?.closed) {
				const nextPromoted = await ctx.lockManager.releaseLocks(roomId, taskId);
				if (nextPromoted.length > 0) {
					await handlePromotedTasks(roomId, nextPromoted);
				}
				continue;
			}
			await ctx.store.transact((draft) => {
				const current = draft.tasks.find((t) => t.id === taskId);
				if (current && current.status === "waiting" && current.blockReason === "resource_locked") {
					current.status = "queued";
					delete current.blockReason;
					delete current.blockReasonDetail;
					current.updatedAt = Date.now();
				}
			});
			const room = state.rooms.find((r) => r.id === roomId);
			const context = room
				? groupTaskContext(room, state.bots, state.messages, ctx.currentSettings().groupContextBytes)
				: undefined;
			const updatedTask = ctx.store.snapshot().tasks.find((t) => t.id === taskId);
			if (updatedTask) {
				await deliverTask(updatedTask, context);
			}
		}
	}

	async function drainConversation(conversationId?: string) {
		if (!conversationId) return;
		const state = ctx.store.snapshot();
		const next = nextReadyConversationTask(state, conversationId);
		if (!next || ctx.deliveredTasks.has(next.id)) return;
		const room = state.rooms.find((entry) => entry.id === next.roomId);
		await deliverTask(
			next,
			room ? groupTaskContext(room, state.bots, state.messages, ctx.currentSettings().groupContextBytes) : undefined,
		);
	}

	function isSupersededContractTask(state: HubState, task: HubTask): boolean {
		return (
			!!task.contract &&
			state.tasks.some(
				(other) =>
					other.accountId === task.accountId &&
					other.roomId === task.roomId &&
					other.contract?.id === task.contract!.id &&
					other.contract.revision > task.contract!.revision,
			)
		);
	}

	function settlementContext() {
		return { settings: ctx.currentSettings(), getHistoryLimit: ctx.getHistoryLimit };
	}

	function nextReadyConversationTask(state: HubState, conversationId: string) {
		const conversation = state.conversations.find((entry) => entry.id === conversationId);
		if (!conversation || conversation.closed) return;
		const pending = state.tasks.filter(
			(entry) =>
				entry.conversationId === conversationId &&
				(taskPending(entry) || (!entry.outcomeFingerprint && entry.recoveryUntil !== undefined)),
		);
		if (
			pending.some(
				(entry) =>
					entry.status === "running" ||
					entry.cancelRequested ||
					hasTaskLease(entry) ||
					entry.recoveryUntil !== undefined,
			)
		)
			return;
		return pending[0]?.status === "queued" ? pending[0] : undefined;
	}

	async function publishSettlementEffects(result: TaskSettlementEffects, dispatch = true) {
		for (const item of result.settledWakes) {
			const state = ctx.store.snapshot();
			const task = state.tasks.find((entry) => entry.id === item.taskId);
			if (!task) continue;
			ctx.deliveredTasks.delete(task.id);
			await releaseLocksAndWake(task.roomId, task.id);
			void ctx.taskJournalManager
				.append(
					task.id,
					{
						botId: task.botId,
						attemptId: task.attemptId,
						type: "status",
						phase: task.status,
						summary: `Task ${task.status}`,
						output: task.report,
					},
					{ roomId: task.roomId, accountId: task.accountId },
				)
				.catch((cause) => console.warn(`[TaskJournal] Journal append failed for task ${task.id}:`, cause));
			dispatchGroupWebhook(ctx.store, task.roomId, task.status === "completed" ? "task_completed" : "task_failed", {
				taskId: task.id,
				botId: task.botId,
				status: task.status,
				report: task.report,
				text: task.text,
			});
			const message = state.messages.find((entry) => entry.taskIds.includes(task.id) && entry.sender.id === task.botId);
			if (message) dispatchGroupWebhook(ctx.store, task.roomId, "message", message);
			if (dispatch) {
				if (item.wake) await deliverTask(item.wake, item.context);
				await drainConversation(task.conversationId);
			}
		}
		if (!dispatch) return;
		for (const taskId of result.readyTaskIds) {
			const state = ctx.store.snapshot();
			const task = state.tasks.find((entry) => entry.id === taskId);
			const room = state.rooms.find((entry) => entry.id === task?.roomId);
			if (task)
				await deliverTask(
					task,
					room
						? groupTaskContext(room, state.bots, state.messages, ctx.currentSettings().groupContextBytes)
						: undefined,
				);
		}
	}
	/**
	 * 每 Bot 串行队列：并发派活不再直接失败，而是排队并解释"前面还有几个"。
	 * 纯排序在 `bot-queue.ts`，写状态与唤醒在 `hub-task-queue.ts`；
	 * 本文件只注入 ctx.store / deliverTask / 群上下文，不再承载调度逻辑。
	 */
	const botQueue = createBotQueueDispatcher({
		store: ctx.store,
		deliveredTasks: ctx.deliveredTasks,
		deliverTask,
		taskContext: (room, state) =>
			groupTaskContext(room, state.bots, state.messages, ctx.currentSettings().groupContextBytes),
	});
	async function deliverTask(task: HubTask, context?: GroupTaskContext) {
		const state = ctx.store.snapshot();
		const current = state.tasks.find((entry) => entry.id === task.id && entry.attemptId === task.attemptId);
		if (
			!current ||
			current.status !== "queued" ||
			hasTaskLease(current) ||
			current.recoveryUntil !== undefined ||
			current.cancelRequested ||
			current.stopConfirmed ||
			ctx.deliveredTasks.has(task.id)
		)
			return;
		task = current;
		if (task.dependsOnTaskId) {
			const pred = state.tasks.find(
				(entry) =>
					entry.id === task.dependsOnTaskId && entry.roomId === task.roomId && entry.accountId === task.accountId,
			);
			if (!pred || pred.status !== "completed" || pred.cancelRequested || pred.stopConfirmed) return;
		}
		if (task.conversationId && nextReadyConversationTask(state, task.conversationId)?.id !== task.id) {
			// 同一会话的串行由会话顺序裁定：只要前一轮还在跑/持租约，本轮就不是"下一个可执行"。
			const ahead = state.tasks.find(
				(entry) =>
					entry.conversationId === task.conversationId &&
					entry.id !== task.id &&
					(entry.status === "running" || Boolean(entry.leaseToken) || entry.status === "queued"),
			);
			await botQueue.queueBehindConversationTurn(task, ahead?.id ?? "previous turn");
			return;
		}

		// 同一个 Bot 只允许一个执行位：后来者排队（按优先级 + FIFO），而不是报"设备忙"让用户重试。
		const busy = activeTaskForBot(state.tasks, task.botId, ctx.deliveredTasks, task.id);
		if (busy) return botQueue.queueBehindBusyBot(task, busy);

		if (task.resourceLocks && task.resourceLocks.length > 0) {
			const acquired = await ctx.lockManager.acquireLocks({
				roomId: task.roomId,
				taskId: task.id,
				botId: task.botId,
				deviceId: task.deviceId,
				resourceLocks: task.resourceLocks,
			});
			if (!acquired.success) {
				await ctx.store.transact((draft) => {
					const current = draft.tasks.find((entry) => entry.id === task.id && entry.attemptId === task.attemptId);
					if (current && !isTerminal(current.status)) {
						current.status = "waiting";
						current.blockReason = "resource_locked";
						current.blockReasonDetail = `Waiting for locks: ${acquired.conflictingLocks.join(", ")}`;
						current.updatedAt = Date.now();
					}
				});
				return;
			}
		}

		ctx.deliveredTasks.add(task.id);
		const deliver = localFor(task.deviceId)?.onTask ?? ctx.options.onTask ?? ctx.options.relay?.onTask;
		try {
			const latest = ctx.store.snapshot();
			if (
				latest.tasks.find((t) => t.id === task.id)?.cancelRequested ||
				latest.conversations.find((c) => c.id === task.conversationId)?.closed ||
				ctx.validBot(latest, task.botId, task.accountId)?.revision !== task.botRevision ||
				!latest.rooms.some((r) => r.id === task.roomId && r.botIds.includes(task.botId))
			)
				throw new Error("Bot no longer available");
			await ctx.store.transact((draft) => {
				const current = draft.tasks.find((entry) => entry.id === task.id && entry.attemptId === task.attemptId);
				if (current) {
					delete current.blockReason;
					delete current.blockReasonDetail;
					delete current.queuedReason;
					current.leaseToken = randomUUID();
					current.leaseGeneration = (current.leaseGeneration ?? 0) + 1;
					current.lastHeartbeatAt = Date.now();
					task.leaseToken = current.leaseToken;
					task.leaseGeneration = current.leaseGeneration;

					if (current.contract && !current.contextManifest) {
						const activeTaskState = draft.conversations.find((entry) => entry.id === task.conversationId)?.taskState;
						current.contextManifest = createContextManifest({
							contract: current.contract,
							executionPolicy: { deviceId: current.deviceId, botId: current.botId, botRevision: current.botRevision },
							context: context ?? null,
							taskState: activeTaskState ?? null,
							inputs: contractInputReferences(current.contract),
							policyRef: "server/device-center/group-context.ts#groupTaskContext",
							truncationBudget: ctx.currentSettings().groupContextBytes,
						});
					}
					if (current.contextManifest) {
						task.contextManifest = current.contextManifest;
					}
				}
				const conversation = draft.conversations.find((entry) => entry.id === task.conversationId);
				if (conversation && !conversation.closed) {
					conversation.latestTaskId = task.id;
					conversation.updatedAt = Date.now();
				}
			});
			const committed = ctx.store.snapshot();
			if (
				committed.tasks.find((entry) => entry.id === task.id)?.cancelRequested ||
				committed.conversations.find((entry) => entry.id === task.conversationId)?.closed
			)
				throw new Error("Conversation stopped before delivery");
			const taskState = committed.conversations.find((entry) => entry.id === task.conversationId)?.taskState;
			const wire: DeliveryTask = {
				...task,
				...(task.contextManifest ? {} : { context, taskState }),
				executionMode: task.executionMode ?? task.contract?.executionMode ?? "chat",
			};
			if (Buffer.byteLength(JSON.stringify({ type: "task", task: wire })) > RELAY_LIMITS.frame)
				throw new HttpError(413, `Task payload exceeds relay frame size of ${RELAY_LIMITS.frame} bytes`);
			if (!deliver || (await deliver(task.deviceId, wire)) === false) throw new Error("Delivery rejected");
		} catch (error) {
			const failure = await ctx.store.transact((draft) => {
				const current = draft.tasks.find((entry) => entry.id === task.id && entry.attemptId === task.attemptId);
				if (!current || isTerminal(current.status) || current.cancelRequested) return;
				const notice = recordTaskOutcome(
					draft,
					current,
					{
						status: "failed",
						report:
							error instanceof HttpError && error.status === 413
								? error.message
								: "Task delivery failed; submit a new request to retry.",
					},
					settlementContext(),
				);
				const result = settleTaskDependencies(draft, settlementContext());
				if (notice) result.settledWakes.unshift(notice);
				return result;
			});
			if (failure) await publishSettlementEffects(failure);
		} finally {
			if (isTerminal(ctx.store.snapshot().tasks.find((entry) => entry.id === task.id)?.status ?? "interrupted")) {
				ctx.deliveredTasks.delete(task.id);
				await releaseLocksAndWake(task.roomId, task.id);
				await drainConversation(task.conversationId);
			}
		}
	}
	async function acceptTaskEvent(deviceId: string, event: HubTaskEvent) {
		if (
			!event ||
			typeof event.taskId !== "string" ||
			typeof event.attemptId !== "string" ||
			typeof event.botId !== "string" ||
			!isReportableTaskStatus(event.status)
		)
			fail(400, "Invalid task event");
		if (
			(event.report !== undefined &&
				(typeof event.report !== "string" || Buffer.byteLength(event.report) > 64 * 1024)) ||
			(event.error !== undefined && (typeof event.error !== "string" || event.error.length > 4096))
		)
			fail(400, "Invalid task outcome");
		let reportMetadata: import("../../shared/protocol.js").DeviceTaskReportMetadata | undefined;
		try {
			if (event.reportMetadata !== undefined) reportMetadata = parseReportMetadata(event.reportMetadata);
		} catch {
			fail(400, "Invalid report metadata");
		}
		const result = await ctx.store.transact((draft) => {
			if (event.status !== "running") {
				const device = draft.devices.find((entry) => entry.id === deviceId);
				const targetTask = draft.tasks.find(
					(entry) =>
						entry.id === event.taskId &&
						entry.deviceId === deviceId &&
						entry.botId === event.botId &&
						entry.accountId === device?.accountId,
				);
				const settled = settleTaskTerminalOutcome(
					draft,
					deviceId,
					{ ...event, type: "task_event", reportMetadata } as DeviceTaskEventFrame,
					settlementContext(),
				);
				if (!settled.accepted)
					throw Object.assign(new HttpError(settled.statusCode ?? 409, settled.reason ?? "Outcome rejected"), {
						permanent: settled.permanent,
						reasonCode: settled.reasonCode,
					});

				if (targetTask) {
					const validation = validateCodeArtifactOutcome({
						task: targetTask,
						artifact: event.artifact,
						executionCompleted: event.executionCompleted,
						artifactProduced: event.artifactProduced,
					});
					if (!validation.valid) fail(400, `Invalid code task outcome: ${validation.reason}`);
					if (!settled.duplicate && validation.artifact) targetTask.artifact = validation.artifact;
				}
				return settled;
			}
			const device = draft.devices.find((entry) => entry.id === deviceId);
			const task = draft.tasks.find(
				(entry) =>
					entry.id === event.taskId &&
					entry.deviceId === deviceId &&
					entry.botId === event.botId &&
					entry.accountId === device?.accountId,
			);
			const bot = draft.bots.find(
				(entry) => entry.id === event.botId && entry.deviceId === deviceId && entry.accountId === device?.accountId,
			);
			if (
				!task ||
				!device ||
				!bot ||
				!draft.rooms.some((room) => room.id === task.roomId && room.botIds.includes(bot.id))
			)
				fail(404, "Task missing");
			if (
				task.attemptId !== event.attemptId ||
				task.leaseToken !== event.leaseToken ||
				task.leaseGeneration !== event.leaseGeneration
			)
				fail(409, "Attempt or lease mismatch");
			if (isSupersededContractTask(draft, task)) fail(409, "Contract revision superseded");
			if (!bot.enabled || bot.revision !== task.botRevision || task.cancelRequested || task.stopConfirmed)
				fail(409, "Task unavailable");
			if (task.recoveryUntil !== undefined && Date.now() > task.recoveryUntil) fail(409, "Recovery window expired");
			// 设备收到任务后的第一帧就是这个 running 事件，且发生在本地调度入队之前：
			// 它只能证明"设备拿到了任务"，不能证明"真的开始执行了"（后者看 lastLeaseRenewAt）。
			if (task.acknowledgedAt === undefined) task.acknowledgedAt = Date.now();
			if (task.status === "running") {
				delete task.recoveryUntil;
				return { task, duplicate: true };
			}
			if (task.status !== "queued" && !isRecoveringTask(task, Date.now())) fail(409, "Invalid task transition");
			delete task.recoveryUntil;
			task.status = "running";
			task.updatedAt = Date.now();
			return { task, duplicate: false };
		});
		if (!result.duplicate && "settledWakes" in result)
			await publishSettlementEffects({
				settledWakes: result.settledWakes ?? [],
				readyTaskIds: result.readyTaskIds ?? [],
				cascadedFailedTaskIds: result.cascadedFailedTaskIds ?? [],
			});
		if (!result.duplicate && event.status === "running") {
			const task = result.task!;
			void ctx.taskJournalManager
				.append(
					task.id,
					{ botId: task.botId, attemptId: task.attemptId, type: "status", phase: "running", summary: "Task running" },
					{ roomId: task.roomId, accountId: task.accountId },
				)
				.catch((cause) => console.warn(`[TaskJournal] Journal append failed for task ${task.id}:`, cause));
		}
		return result.task!;
	}

	const recovery = await ctx.store.transact((draft) =>
		rescanReadyTasksOnRecovery(draft, Date.now(), 60_000, settlementContext()),
	);
	await publishSettlementEffects(recovery, false);

	async function resumeQueuedTasks(deviceId?: string) {
		for (const task of ctx.store.snapshot().tasks) {
			if (
				(deviceId && task.deviceId !== deviceId) ||
				task.status !== "queued" ||
				hasTaskLease(task) ||
				task.recoveryUntil !== undefined
			)
				continue;
			const state = ctx.store.snapshot();
			const room = state.rooms.find((entry) => entry.id === task.roomId);
			await deliverTask(
				task,
				room ? groupTaskContext(room, state.bots, state.messages, ctx.currentSettings().groupContextBytes) : undefined,
			);
		}
	}
	async function reconcilePendingPublications(deviceId?: string) {
		if (!ctx.options.relay?.callDevice) return [];
		try {
			return await reconcilePendingIntegrations(
				ctx.store,
				{
					callDeviceCommand: (id, action, payload, opts) =>
						ctx.options.relay!.callDevice!(id, action as any, payload, opts),
				},
				{ limit: 16, deviceId },
			);
		} catch (cause) {
			console.warn("[HubRecovery] Publication query failed", cause);
			return [];
		}
	}
	void reconcilePendingPublications();
	let sweepInflight = false;
	const recoverySweepTimer = setInterval(() => {
		void reconcilePendingPublications();
		if (sweepInflight) return;
		const now = Date.now();
		if (
			!ctx.store
				.snapshot()
				.tasks.some(
					(task) =>
						(task.recoveryUntil !== undefined && now > task.recoveryUntil) ||
						taskStartStalled(task, now) ||
						taskLeaseIdle(task, now),
				)
		)
			return;
		sweepInflight = true;
		void (async () => {
			try {
				const settled = await ctx.store.transact((draft) =>
					sweepExpiredRecoveryLeases(draft, now, settlementContext()),
				);
				await publishSettlementEffects(settled);
				for (const taskId of await ctx.lockManager.cleanupExpiredLocks()) {
					const task = ctx.store.snapshot().tasks.find((entry) => entry.id === taskId);
					if (task) await handlePromotedTasks(task.roomId, [taskId]);
				}
			} catch (cause) {
				console.warn("[HubRecovery] Sweep transaction failed", cause);
			} finally {
				sweepInflight = false;
			}
		})();
	}, 10_000);
	recoverySweepTimer.unref();

	async function claimTask(deviceId: string, claim: DeviceTaskClaim): Promise<DeviceTaskClaimResult> {
		if (
			!claim ||
			typeof claim.taskId !== "string" ||
			typeof claim.attemptId !== "string" ||
			typeof claim.botId !== "string" ||
			typeof claim.leaseToken !== "string" ||
			!claim.leaseToken
		) {
			return {
				taskId: claim?.taskId ?? "",
				attemptId: claim?.attemptId ?? "",
				accepted: false,
				reason: "Invalid claim payload or missing leaseToken",
			};
		}
		return await ctx.store.transact((draft) => {
			const device = draft.devices.find((d) => d.id === deviceId);
			const task = draft.tasks.find(
				(t) =>
					t.id === claim.taskId &&
					t.deviceId === deviceId &&
					t.botId === claim.botId &&
					t.attemptId === claim.attemptId &&
					t.accountId === device?.accountId,
			);
			if (!task || !device) {
				return { taskId: claim.taskId, attemptId: claim.attemptId, accepted: false, reason: "Task not found" };
			}
			if (isSupersededContractTask(draft, task))
				return {
					taskId: claim.taskId,
					attemptId: claim.attemptId,
					accepted: false,
					reason: "Contract revision superseded",
				};
			if (task.recoveryUntil !== undefined && Date.now() > task.recoveryUntil)
				return { taskId: claim.taskId, attemptId: claim.attemptId, accepted: false, reason: "Recovery window expired" };
			const inRecovery = isRecoveringTask(task, Date.now());
			if (task.outcomeFingerprint || (isTerminal(task.status) && !inRecovery)) {
				return {
					taskId: claim.taskId,
					attemptId: claim.attemptId,
					accepted: false,
					reason: "Task already terminated",
				};
			}
			if (task.cancelRequested || task.stopConfirmed) {
				return { taskId: claim.taskId, attemptId: claim.attemptId, accepted: false, reason: "Task stop requested" };
			}
			const bot = draft.bots.find(
				(b) => b.id === task.botId && b.deviceId === deviceId && b.accountId === device.accountId,
			);
			if (!bot || !bot.enabled || bot.revision !== task.botRevision) {
				return {
					taskId: claim.taskId,
					attemptId: claim.attemptId,
					accepted: false,
					reason: "Bot configuration changed or disabled",
				};
			}
			const room = draft.rooms.find((r) => r.id === task.roomId && r.botIds.includes(task.botId));
			if (!room) {
				return {
					taskId: claim.taskId,
					attemptId: claim.attemptId,
					accepted: false,
					reason: "Bot no longer member of room",
				};
			}
			if (task.leaseToken !== claim.leaseToken) {
				return { taskId: claim.taskId, attemptId: claim.attemptId, accepted: false, reason: "Lease token mismatch" };
			}
			if (task.leaseGeneration !== undefined && claim.leaseGeneration !== task.leaseGeneration) {
				return {
					taskId: claim.taskId,
					attemptId: claim.attemptId,
					accepted: false,
					reason: "Lease generation mismatch",
				};
			}

			if (task.status !== "running" && !(task.status === "queued" && hasTaskLease(task)) && !inRecovery) {
				return {
					taskId: claim.taskId,
					attemptId: claim.attemptId,
					accepted: false,
					reason: "Task not running or recovery window closed",
				};
			}

			delete task.recoveryUntil;
			task.status = "running";
			task.updatedAt = Date.now();
			task.lastHeartbeatAt = Date.now();
			return { taskId: claim.taskId, attemptId: claim.attemptId, accepted: true };
		});
	}

	async function renewTaskLease(deviceId: string, renew: DeviceTaskLeaseRenew): Promise<DeviceTaskLeaseResult> {
		if (
			!renew ||
			typeof renew.taskId !== "string" ||
			typeof renew.attemptId !== "string" ||
			typeof renew.botId !== "string" ||
			typeof renew.leaseToken !== "string" ||
			!renew.leaseToken
		) {
			return {
				taskId: renew?.taskId ?? "",
				attemptId: renew?.attemptId ?? "",
				accepted: false,
				reason: "Invalid renew payload or missing leaseToken",
			};
		}
		const result = await ctx.store.transact((draft) => {
			const device = draft.devices.find((d) => d.id === deviceId);
			const task = draft.tasks.find(
				(t) =>
					t.id === renew.taskId &&
					t.deviceId === deviceId &&
					t.botId === renew.botId &&
					t.attemptId === renew.attemptId &&
					t.accountId === device?.accountId,
			);
			if (!task || !device || task.status !== "running") {
				return { taskId: renew.taskId, attemptId: renew.attemptId, accepted: false, reason: "Task not running" };
			}
			if (isSupersededContractTask(draft, task))
				return {
					taskId: renew.taskId,
					attemptId: renew.attemptId,
					accepted: false,
					reason: "Contract revision superseded",
				};
			if (task.cancelRequested || task.stopConfirmed) {
				return { taskId: renew.taskId, attemptId: renew.attemptId, accepted: false, reason: "Task stop requested" };
			}
			if (task.recoveryUntil !== undefined && Date.now() > task.recoveryUntil)
				return { taskId: renew.taskId, attemptId: renew.attemptId, accepted: false, reason: "Recovery window expired" };
			if (task.leaseToken !== renew.leaseToken) {
				return { taskId: renew.taskId, attemptId: renew.attemptId, accepted: false, reason: "Lease token mismatch" };
			}
			if (task.leaseGeneration !== undefined && renew.leaseGeneration !== task.leaseGeneration) {
				return {
					taskId: renew.taskId,
					attemptId: renew.attemptId,
					accepted: false,
					reason: "Lease generation mismatch",
				};
			}
			const bot = draft.bots.find(
				(b) => b.id === task.botId && b.deviceId === deviceId && b.accountId === device.accountId,
			);
			if (!bot || !bot.enabled || bot.revision !== task.botRevision) {
				return {
					taskId: renew.taskId,
					attemptId: renew.attemptId,
					accepted: false,
					reason: "Bot configuration changed or disabled",
				};
			}
			const room = draft.rooms.find((r) => r.id === task.roomId && r.botIds.includes(task.botId));
			if (!room) {
				return {
					taskId: renew.taskId,
					attemptId: renew.attemptId,
					accepted: false,
					reason: "Bot no longer member of room",
				};
			}

			const hasActiveInteraction = ctx.liveInteractions(task.roomId, task.accountId).some((i) => i.taskId === task.id);
			const now = Date.now();
			// 续租本身就是"执行端确实接手了"的证据：即使本轮没有新活动（模型在长时间思考），
			// 也要记下来，否则无法把"在跑但很安静"与"派发出去后从未启动"区分开。
			task.lastLeaseRenewAt = now;
			if (renew.hasActivity || hasActiveInteraction) {
				task.lastHeartbeatAt = now;
				task.updatedAt = now;
			}
			return { taskId: renew.taskId, attemptId: renew.attemptId, accepted: true, roomId: task.roomId };
		});
		if (result.accepted && (result as { roomId?: string }).roomId) {
			// 运行中任务续租即续锁：长任务（>10min TTL）不因锁到期被静默摘锁、互斥不中断。
			try {
				await ctx.lockManager.renewLocks((result as { roomId: string }).roomId, renew.taskId);
			} catch {}
		}
		// transact 返回含内部 roomId，协议只允许 taskId/attemptId/accepted/reason，剥离后再返回。
		const { roomId: _omit, ...publicResult } = result as unknown as Record<string, unknown>;
		return publicResult as unknown as DeviceTaskLeaseResult;
	}

	const toolLifecycleSeqs = new Map<string, number>();

	async function acceptTaskToolLifecycle(
		deviceId: string,
		frame: import("../../shared/protocol.js").DeviceTaskToolLifecycleFrame,
	): Promise<void> {
		const state = ctx.store.snapshot();
		const device = state.devices.find((d) => d.id === deviceId);
		const task = state.tasks.find(
			(t) =>
				t.id === frame.taskId &&
				t.deviceId === deviceId &&
				t.botId === frame.botId &&
				t.attemptId === frame.attemptId &&
				t.accountId === device?.accountId,
		);
		if (!task || !device) return;
		const room = state.rooms.find((r) => r.id === task.roomId && r.accountId === task.accountId);
		if (!room) return;

		if (typeof frame.sequence === "number" && Number.isSafeInteger(frame.sequence)) {
			const seqKey = `${task.id}:${task.attemptId}`;
			const prevSeq = toolLifecycleSeqs.get(seqKey);
			if (prevSeq !== undefined && frame.sequence <= prevSeq) return;
			toolLifecycleSeqs.set(seqKey, frame.sequence);
		}

		const typeMapping = {
			start: "tool_start" as const,
			progress: "tool_progress" as const,
			end: "tool_end" as const,
			failed: "tool_failed" as const,
		};
		const entryType = typeMapping[frame.phase] || "tool_progress";

		await ctx.taskJournalManager
			.append(
				task.id,
				{
					botId: task.botId,
					attemptId: task.attemptId,
					type: entryType,
					phase: "running",
					toolName: frame.toolName,
					toolCallId: frame.callId,
					summary: frame.summary,
					parametersPreview: frame.parametersPreview,
					output: frame.outputSnippet,
				},
				{ roomId: task.roomId, accountId: task.accountId },
			)
			.catch((err) => {
				console.warn(`[TaskJournal] Tool lifecycle append error for ${task.id}:`, err);
			});
	}

	async function acceptTaskPlanReady(
		deviceId: string,
		frame: import("../../shared/protocol.js").DeviceTaskPlanReadyFrame,
	): Promise<boolean> {
		if (
			!frame ||
			typeof frame.taskId !== "string" ||
			typeof frame.botId !== "string" ||
			typeof frame.attemptId !== "string"
		)
			return false;
		const plan = validateTaskPlan(frame.plan);
		if (!plan) return false;
		return ctx.store.transact((draft) => {
			const device = draft.devices.find((d) => d.id === deviceId);
			const task = draft.tasks.find(
				(t) =>
					t.id === frame.taskId &&
					t.deviceId === deviceId &&
					t.botId === frame.botId &&
					t.attemptId === frame.attemptId &&
					t.accountId === device?.accountId,
			);
			if (!device || !task) return false;
			const bot = draft.bots.find(
				(b) => b.id === frame.botId && b.deviceId === deviceId && b.accountId === device.accountId,
			);
			if (!bot || !bot.enabled || bot.revision !== task.botRevision) return false;
			const room = draft.rooms.find(
				(r) => r.id === task.roomId && r.accountId === task.accountId && r.botIds.includes(bot.id),
			);
			if (
				!room ||
				!task.planOnly ||
				task.status !== "running" ||
				task.plan?.state === "approved" ||
				(bot.tools && !bot.tools.includes("plan_update"))
			)
				return false;
			if (task.plan?.state === "ready") return JSON.stringify(task.plan) === JSON.stringify(plan);
			task.plan = plan;
			task.updatedAt = Date.now();
			return true;
		});
	}

	async function onTaskDisconnect(deviceId: string, taskId: string, attemptId: string): Promise<void> {
		// 本机设备的 WS 掉了不等于设备掉了：任务就跑在这个进程里。把它的在飞任务推进
		// recovery 窗口只会在一次重连抖动后误中断对话框。
		if (localFor(deviceId)) return;
		const now = Date.now();
		const recoveryGraceMs = 60_000;
		await ctx.store.transact((draft) => {
			const task = draft.tasks.find((t) => t.id === taskId && t.deviceId === deviceId && t.attemptId === attemptId);
			if (
				task &&
				!task.outcomeFingerprint &&
				(task.status === "running" || (task.status === "queued" && hasTaskLease(task)))
			) {
				task.recoveryUntil ??= now + recoveryGraceMs;
				task.updatedAt = now;
			}
		});
	}

	const localExecutor = { current: undefined as LocalTaskExecutor | undefined };
	const localFor = (deviceId: string) =>
		localExecutor.current && localExecutor.current.deviceId === deviceId ? localExecutor.current : undefined;

	return {
		releaseLocksAndWake,
		drainConversation,
		settlementContext,
		publishSettlementEffects,
		botQueue,
		deliverTask,
		acceptTaskEvent,
		resumeQueuedTasks,
		reconcilePendingPublications,
		recoverySweepTimer,
		claimTask,
		renewTaskLease,
		acceptTaskToolLifecycle,
		acceptTaskPlanReady,
		onTaskDisconnect,
		localExecutor,
		localFor,
	};
}

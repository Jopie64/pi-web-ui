/**
 * 设备吊销与 Bot 注册/查询 HTTP 路由（从 `server/device-center/hub.ts` 拆出）。
 */
import type { Express, Request } from "express";
import type { IncomingMessage } from "node:http";
import { assertNoApplyingIntegration } from "./delivery-authority.js";
import { fail } from "./http-error.js";
import { DeviceHubStore, isTerminal, type HubState } from "./store.js";
import { recordTaskOutcome, settleTaskDependencies, type TaskSettlementContext } from "./task-settlement.js";

function text(value: unknown, max = 16384): string {
	return typeof value === "string" ? value.slice(0, max) : "";
}

export interface HubBotRoutesDeps {
	app: Express;
	store: DeviceHubStore;
	agents: WeakMap<IncomingMessage, { device: { id: string }; account: { id: string; username: string } }>;
	account: (req: Request) => { id: string; username: string };
	settlementContext: () => TaskSettlementContext;
	publishSettlementEffects: (settlement: ReturnType<typeof settleTaskDependencies>) => Promise<void>;
	clearDevicePairs: (deviceId: string) => void;
	onRevokeDevice?: (deviceId: string) => unknown;
	retirePortal?: (deviceId: string) => void | Promise<void>;
	isOnline?: (deviceId: string) => boolean;
}

export function mountHubBotRoutes(deps: HubBotRoutesDeps): void {
	const {
		app,
		store,
		agents,
		account,
		settlementContext,
		publishSettlementEffects,
		clearDevicePairs,
		onRevokeDevice,
		retirePortal,
		isOnline,
	} = deps;

	app.post("/api/devices/:id/revoke", async (req, res) => {
		const owner = account(req);
		const id = String(req.params.id);
		const settlement = await store.transact((draft) => {
			if (!draft.devices.some((device) => device.id === id && device.accountId === owner.id))
				fail(404, "Device missing");
			draft.devices = draft.devices.filter((device) => device.id !== id);
			const removedBots = new Set(draft.bots.filter((b) => b.deviceId === id).map((b) => b.id));
			draft.bots = draft.bots.filter((b) => b.deviceId !== id);
			for (const room of draft.rooms) {
				room.botIds = room.botIds.filter((botId) => !removedBots.has(botId));
				if (room.primaryBotId && removedBots.has(room.primaryBotId)) delete room.primaryBotId;
			}
			for (const conversation of draft.conversations)
				if (!conversation.closed && removedBots.has(conversation.botId)) {
					conversation.closed = true;
					conversation.closedReason = "device_revoked";
					conversation.updatedAt = Date.now();
				}
			const notices = [];
			for (const task of draft.tasks) {
				if (task.deviceId !== id || (isTerminal(task.status) && !task.recoveryUntil)) continue;
				task.cancelRequested = true;
				const notice = recordTaskOutcome(
					draft,
					task,
					{ status: "interrupted", report: "Device revoked; task interrupted." },
					settlementContext(),
				);
				if (notice) notices.push(notice);
			}
			const result = settleTaskDependencies(draft, settlementContext());
			result.settledWakes.unshift(...notices);
			return result;
		});
		await publishSettlementEffects(settlement);
		clearDevicePairs(id);
		await onRevokeDevice?.(id);
		await retirePortal?.(id);
		res.json({ ok: true });
	});

	app.get("/api/bots", (req, res) => {
		const owner = account(req);
		const state = store.snapshot();
		res.json({
			bots: state.bots
				.filter((b) => b.accountId === owner.id)
				.map((b) => ({
					...b,
					deviceName: state.devices.find((device) => device.id === b.deviceId && device.accountId === owner.id)?.name,
					online: isOnline?.(b.deviceId) ?? false,
				})),
		});
	});

	app.put("/api/agent/bots", async (req, res) => {
		const owner = account(req);
		const device = agents.get(req)!.device;
		const rows = req.body?.bots;
		if (!Array.isArray(rows) || rows.length > 128 || new Set(rows.map((b) => b?.id)).size !== rows.length)
			fail(400, "Invalid Bots");
		const incoming = rows.map((b) => {
			const id = text(b?.id, 128),
				name = text(b?.name, 128);
			if (
				typeof b?.description !== "string" ||
				Buffer.byteLength(b.description) > 2048 ||
				typeof b.enabled !== "boolean" ||
				!Number.isSafeInteger(b.revision) ||
				b.revision < 1
			)
				fail(400, "Invalid Bot registration");
			if (
				b.tools !== undefined &&
				(!Array.isArray(b.tools) ||
					b.tools.length > 256 ||
					b.tools.some(
						(toolName: unknown) => typeof toolName !== "string" || !toolName.trim() || toolName.length > 128,
					))
			)
				fail(400, "Invalid Bot tools");
			return {
				id,
				name,
				description: b.description,
				enabled: b.enabled,
				revision: b.revision,
				...(b.tools === undefined ? {} : { tools: [...new Set<string>(b.tools)] }),
			};
		});
		const bots = await store.transact((draft: HubState) => {
			if (!draft.devices.some((d) => d.id === device.id && d.accountId === owner.id)) fail(401, "Device revoked");
			const changedBotIds = new Set(
				draft.bots
					.filter((bot) => {
						if (bot.accountId !== owner.id || bot.deviceId !== device.id) return false;
						const next = incoming.find((row) => row.id === bot.id);
						return (
							!next ||
							next.revision !== bot.revision ||
							next.enabled !== bot.enabled ||
							(next.tools !== undefined && JSON.stringify(next.tools) !== JSON.stringify(bot.tools))
						);
					})
					.map((bot) => bot.id),
			);
			for (const room of draft.rooms)
				if (room.accountId === owner.id && room.botIds.some((id) => changedBotIds.has(id)))
					assertNoApplyingIntegration(draft, owner.id, room.id);
			if (
				draft.tasks.some(
					(task) =>
						task.deviceId === device.id &&
						!isTerminal(task.status) &&
						!incoming.some((bot) => bot.id === task.botId && bot.enabled && bot.revision === task.botRevision),
				)
			)
				throw Object.assign(new Error("Stop active Bot tasks before changing registration"), {
					status: 409,
					code: "ACTIVE_TASKS",
				});
			for (const row of incoming) {
				const previous = draft.bots.find((b) => b.id === row.id);
				if (previous && (previous.deviceId !== device.id || previous.accountId !== owner.id))
					fail(403, "Bot belongs to another device");
				if (
					previous &&
					(row.revision < previous.revision ||
						(row.revision === previous.revision &&
							(["name", "description", "enabled"].some(
								(k) => previous[k as keyof typeof previous] !== row[k as keyof typeof row],
							) ||
								(row.tools !== undefined &&
									previous.tools !== undefined &&
									JSON.stringify(previous.tools) !== JSON.stringify(row.tools)))))
				)
					fail(409, "Bot revision is stale");
				if (previous) Object.assign(previous, row, { updatedAt: Date.now() });
				else
					draft.bots.push({
						...row,
						deviceId: device.id,
						accountId: owner.id,
						createdAt: Date.now(),
						updatedAt: Date.now(),
					});
			}
			for (const bot of draft.bots)
				if (bot.deviceId === device.id && !incoming.some((b) => b.id === bot.id)) {
					bot.enabled = false;
					bot.updatedAt = Date.now();
				}
			return draft.bots.filter((b) => b.deviceId === device.id);
		});
		res.json({ bots, accountId: owner.id });
	});
}

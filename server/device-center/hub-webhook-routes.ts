/**
 * 群组 Webhook 管理 HTTP 路由（从 `server/device-center/hub.ts` 拆出）。
 */
import { randomUUID } from "node:crypto";
import type { Express, Request, Response } from "express";
import type { IncomingMessage } from "node:http";
import type { createGroupEvents } from "./group-events.js";
import { fail } from "./http-error.js";
import { ALLOWED_WEBHOOK_EVENTS, createWebhookToken, validateWebhookInput } from "./hub-webhooks.js";
import type { DeviceHubStore, GroupWebhook } from "./store.js";

export interface HubWebhookRoutesDeps {
	app: Express;
	store: DeviceHubStore;
	groupEvents: ReturnType<typeof createGroupEvents>;
	agents: WeakMap<IncomingMessage, unknown>;
	account: (req: Request) => { id: string; username: string };
}

export function mountHubWebhookRoutes(deps: HubWebhookRoutesDeps): void {
	const { app, store, groupEvents, agents, account } = deps;

	app.get("/api/rooms/:id/webhooks", (req, res) => {
		const owner = account(req);
		if (agents.has(req)) fail(403, "Webhook management requires a user session");
		const state = store.snapshot();
		const room = state.rooms.find((r) => r.id === req.params.id && r.accountId === owner.id);
		if (!room) fail(404, "Room missing");
		res.setHeader("Cache-Control", "no-store");
		res.json({ webhooks: room.webhooks ?? [] });
	});

	app.post("/api/rooms/:id/webhooks", async (req, res) => {
		const owner = account(req);
		if (agents.has(req)) fail(403, "Webhook management requires a user session");
		const validated = validateWebhookInput(req.body, false);
		let created: GroupWebhook | undefined;
		await store.transact((state) => {
			const room = state.rooms.find((r) => r.id === req.params.id && r.accountId === owner.id);
			if (!room) fail(404, "Room missing");
			if (!room.webhooks) room.webhooks = [];
			if (room.webhooks.length >= 32) fail(409, "Maximum webhooks limit reached");
			const now = Date.now();
			created = {
				id: randomUUID(),
				roomId: room.id,
				name: validated.name!,
				type: validated.type!,
				enabled: validated.enabled ?? true,
				createdAt: now,
				updatedAt: now,
				...(validated.type === "incoming"
					? {
							token: createWebhookToken(),
							allowBotTrigger: validated.allowBotTrigger ?? true,
						}
					: {
							url: validated.url,
							secret: validated.secret,
							events: validated.events ?? [...ALLOWED_WEBHOOK_EVENTS],
							relayViaHub: validated.relayViaHub ?? true,
						}),
			};
			room.webhooks.push(created);
		});
		groupEvents.invalidate(String(req.params.id));
		res.json({ webhook: created });
	});

	const handleWebhookUpdate = async (req: Request, res: Response) => {
		const owner = account(req);
		if (agents.has(req)) fail(403, "Webhook management requires a user session");
		const validated = validateWebhookInput(req.body, true);
		let updated: GroupWebhook | undefined;
		await store.transact((state) => {
			const room = state.rooms.find((r) => r.id === req.params.id && r.accountId === owner.id);
			if (!room) fail(404, "Room missing");
			const hook = room.webhooks?.find((w) => w.id === req.params.webhookId);
			if (!hook) fail(404, "Webhook missing");
			if (validated.name !== undefined) hook.name = validated.name;
			if (validated.enabled !== undefined) hook.enabled = validated.enabled;
			if (hook.type === "incoming") {
				if (validated.allowBotTrigger !== undefined) hook.allowBotTrigger = validated.allowBotTrigger;
			} else {
				if (validated.url !== undefined) hook.url = validated.url;
				if (validated.secret !== undefined) hook.secret = validated.secret;
				if (validated.events !== undefined) hook.events = validated.events;
				if (validated.relayViaHub !== undefined) hook.relayViaHub = validated.relayViaHub;
			}
			hook.updatedAt = Date.now();
			updated = hook;
		});
		groupEvents.invalidate(String(req.params.id));
		res.json({ webhook: updated });
	};

	app.put("/api/rooms/:id/webhooks/:webhookId", handleWebhookUpdate);
	app.post("/api/rooms/:id/webhooks/:webhookId", handleWebhookUpdate);

	app.post("/api/rooms/:id/webhooks/:webhookId/regenerate-token", async (req, res) => {
		const owner = account(req);
		if (agents.has(req)) fail(403, "Webhook management requires a user session");
		let updated: GroupWebhook | undefined;
		await store.transact((state) => {
			const room = state.rooms.find((r) => r.id === req.params.id && r.accountId === owner.id);
			if (!room) fail(404, "Room missing");
			const hook = room.webhooks?.find((w) => w.id === req.params.webhookId);
			if (!hook) fail(404, "Webhook missing");
			if (hook.type !== "incoming") fail(400, "Only incoming webhooks have tokens");
			hook.token = createWebhookToken();
			hook.updatedAt = Date.now();
			updated = hook;
		});
		groupEvents.invalidate(String(req.params.id));
		res.json({ webhook: updated });
	});

	const handleWebhookDelete = async (req: Request, res: Response) => {
		const owner = account(req);
		if (agents.has(req)) fail(403, "Webhook management requires a user session");
		await store.transact((state) => {
			const room = state.rooms.find((r) => r.id === req.params.id && r.accountId === owner.id);
			if (!room) fail(404, "Room missing");
			if (!room.webhooks?.some((w) => w.id === req.params.webhookId)) fail(404, "Webhook missing");
			room.webhooks = room.webhooks.filter((w) => w.id !== req.params.webhookId);
		});
		groupEvents.invalidate(String(req.params.id));
		res.json({ deleted: true });
	};

	app.delete("/api/rooms/:id/webhooks/:webhookId", handleWebhookDelete);
	app.post("/api/rooms/:id/webhooks/:webhookId/delete", handleWebhookDelete);

	app.post("/api/rooms/:id/hub-relay", async (req, res) => {
		const owner = account(req);
		if (agents.has(req)) fail(403, "Webhook management requires a user session");
		const rawUrl = req.body?.hubRelayBaseUrl;
		let baseUrl: string | undefined;
		if (rawUrl !== undefined && rawUrl !== null && rawUrl !== "") {
			if (typeof rawUrl !== "string") fail(400, "Invalid hubRelayBaseUrl");
			try {
				const parsed = new URL(rawUrl.trim());
				if (parsed.protocol !== "http:" && parsed.protocol !== "https:") fail(400, "Invalid protocol");
				baseUrl = parsed.origin;
			} catch {
				fail(400, "hubRelayBaseUrl must be a valid HTTP(S) URL");
			}
		}
		await store.transact((state) => {
			const room = state.rooms.find((r) => r.id === req.params.id && r.accountId === owner.id);
			if (!room) fail(404, "Room missing");
			room.hubRelayBaseUrl = baseUrl;
		});
		groupEvents.invalidate(String(req.params.id));
		res.json({ hubRelayBaseUrl: baseUrl });
	});
}

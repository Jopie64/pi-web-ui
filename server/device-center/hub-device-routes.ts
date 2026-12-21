/**
 * 设备备注、别名/门户分配与网页直达代理路由（从 `server/device-center/hub.ts` 拆出）。
 */
import type { Express, Request, Response } from "express";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DevicePortals } from "./device-portals.js";
import { fail } from "./http-error.js";
import { DeviceHubStore, publicDevice } from "./store.js";

export interface HubDeviceRoutesDeps {
	app: Express;
	store: DeviceHubStore;
	users: WeakMap<IncomingMessage, { device: { id: string } }>;
	account: (req: Request) => { id: string; username: string };
	getAccount: (req: IncomingMessage) => { id: string; username: string } | null | undefined;
	origin: URL;
	portals?: DevicePortals;
	pathAccess?: boolean;
	deviceDomain?: string;
	visibleDevice: (device: ReturnType<typeof publicDevice>) => Record<string, unknown>;
	getRelay: () =>
		| {
				handleAliasOpen?: (req: IncomingMessage, res: ServerResponse, deviceId: string) => Promise<void>;
				handleOpen?: (
					req: Request,
					res: Response,
					deviceId: string,
					ws?: boolean,
					preferLan?: boolean,
					p2pOffer?: unknown,
				) => Promise<void>;
		  }
		| undefined;
}

export function mountHubDeviceRoutes(deps: HubDeviceRoutesDeps): void {
	const { app, store, users, account, getAccount, origin, portals, pathAccess, deviceDomain, visibleDevice, getRelay } =
		deps;

	app.post("/api/devices/:id/remark", async (req, res) => {
		const owner = account(req);
		const id = String(req.params.id);
		const rawRemark = req.body?.remark;
		if (rawRemark !== null && rawRemark !== undefined && typeof rawRemark !== "string") {
			fail(400, "Invalid remark");
		}
		const remark = typeof rawRemark === "string" ? rawRemark.trim().slice(0, 80) : "";
		const updated = await store.transact((draft) => {
			const target = draft.devices.find((d) => d.id === id && d.accountId === owner.id);
			if (!target) fail(404, "Device missing");
			if (remark) {
				target.remark = remark;
			} else {
				delete target.remark;
			}
			return target;
		});
		res.json({ device: visibleDevice(publicDevice(updated)) });
	});

	for (const action of ["alias", "portal"])
		app.post(`/api/devices/:id/${action}`, async (req, res) => {
			const owner = account(req);
			const id = String(req.params.id);
			if (store.getDeviceOwner(id) !== owner.id) fail(404, "Device missing");
			if (!portals) fail(409, "Device portals unavailable");
			if (action === "alias" && typeof req.body?.alias !== "string") fail(400, "Invalid alias");
			await portals.assign(id, owner.id, action === "alias" ? req.body.alias : undefined);
			res.json({ device: visibleDevice(store.getDevice(id)!) });
		});

	app.get("/device/:id", async (req, res) => {
		const owner = getAccount(req);
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("Referrer-Policy", "no-referrer");
		if (!owner) {
			res
				.status(401)
				.type("html")
				.send(
					'<!doctype html><meta charset="utf-8"><p>请先登录设备中心，再打开设备链接。</p><a href="/">Sign in / 登录设备中心</a>',
				);
			return;
		}
		const id = String(req.params.id);
		if (store.getDeviceOwner(id) !== owner.id) fail(404, "Device missing");
		if (!portals && !pathAccess) fail(409, "Device portals unavailable");
		const relay = getRelay();
		if (!relay?.handleAliasOpen) fail(503, "Relay unavailable");
		if (!pathAccess) await portals!.assign(id, owner.id);
		await relay.handleAliasOpen(req, res, id);
	});

	app.get("/:alias", async (req, res, next) => {
		const entry = portals?.resolveAlias(String(req.params.alias));
		if (!entry) return next();
		const owner = getAccount(req);
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("Referrer-Policy", "no-referrer");
		if (!owner) {
			res
				.status(401)
				.type("html")
				.send(
					'<!doctype html><meta charset="utf-8"><p>Sign in to the device hub, then open this address again.</p><a href="/">Sign in / 登录设备中心</a>',
				);
			return;
		}
		if (owner.id !== entry.accountId || store.getDeviceOwner(entry.deviceId) !== owner.id) fail(404, "Device missing");
		const relay = getRelay();
		if (!relay?.handleAliasOpen) fail(503, "Relay unavailable");
		await relay.handleAliasOpen(req, res, entry.deviceId);
	});

	app.post("/api/devices/:id/open", async (req, res) => {
		const owner = account(req);
		const id = String(req.params.id);
		if (store.getDeviceOwner(id) !== owner.id) fail(404, "Device missing");
		if (portals && !deviceDomain && !pathAccess) {
			try {
				await portals.assign(id, owner.id);
			} catch (error) {
				if ((error as { status?: number }).status !== 409) throw error;
				return res
					.status(409)
					.json({ code: "DEVICE_WEB_ORIGIN_REQUIRED", error: "No device portal port is available" });
			}
		}
		if (users.has(req)) req.headers.origin = origin.origin;
		const relay = getRelay();
		if (!relay?.handleOpen) fail(503, "Relay unavailable");
		await relay.handleOpen(
			req,
			res,
			String(req.params.id),
			false,
			users.has(req) && req.body?.preferLan === true,
			users.has(req) ? req.body?.p2pOffer : undefined,
		);
	});
}

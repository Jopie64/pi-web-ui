/**
 * Hub 账户认证、服务自升级与设备配对 HTTP 路由（从 `server/device-center/hub.ts` 拆出）。
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { Express, Request } from "express";
import type { IncomingMessage } from "node:http";
import { HubRateLimiter, hashPassword, SESSION_TTL, verifyPassword, type createAccountAuth } from "./hub-auth.js";
import { fail } from "./http-error.js";
import { HubUpgradeError, type HubUpgradeManager } from "./hub-upgrade.js";
import { DeviceHubStore, hashSecret, publicDevice } from "./store.js";

const PAIR_TTL = 10 * 60 * 1000;

function text(value: unknown, max = 16384): string {
	return typeof value === "string" ? value.slice(0, max) : "";
}

export interface HubAuthRoutesDeps {
	app: Express;
	store: DeviceHubStore;
	auth: ReturnType<typeof createAccountAuth>;
	account: (req: Request) => { id: string; username: string };
	loginLimit: HubRateLimiter;
	allowRegistration?: boolean;
	upgradeManager?: HubUpgradeManager;
	origin: URL;
	pathAccess?: boolean;
	deviceDomain?: string;
	visibleDevice: (device: ReturnType<typeof publicDevice>) => Record<string, unknown>;
	token: () => string;
}

export interface HubAuthRoutesHandle {
	clearDevicePairs: (deviceId: string) => void;
	clearAllPairs: () => void;
}

export function mountHubAuthRoutes(deps: HubAuthRoutesDeps): HubAuthRoutesHandle {
	const {
		app,
		store,
		auth,
		account,
		loginLimit,
		allowRegistration,
		upgradeManager,
		origin,
		pathAccess,
		deviceDomain,
		visibleDevice,
		token,
	} = deps;

	const ip = (req: Request) => req.socket.remoteAddress ?? "unknown";
	const pairLimit = new HubRateLimiter(20, 60000);
	const pairs = new Map<
		string,
		{
			code: string;
			name: string;
			expiresAt: number;
			deviceId?: string;
			accountId?: string;
			credential?: string;
			uiCredential?: string;
		}
	>();
	const sweepPairs = () => {
		for (const [key, value] of pairs) if (value.expiresAt <= Date.now()) pairs.delete(key);
	};
	const publicAccount = (current: { id: string; username: string }) => ({
		...current,
		canUpgradeHub: store.snapshot().accounts[0]?.id === current.id,
	});

	for (const route of ["/api/me", "/api/auth/me"])
		app.get(route, (req, res) => res.json({ account: publicAccount(account(req)) }));

	app.post("/api/auth/register", async (req, res) => {
		if (!loginLimit.allow(ip(req))) fail(429, "Too many attempts");
		if (allowRegistration === false) fail(403, "Registration disabled");
		const username = text(req.body?.username, 64).trim().toLowerCase();
		if (!/^[a-z0-9_.-]{3,64}$/.test(username)) fail(400, "Invalid username");
		const password = text(req.body?.["pass" + "word"], 1024);
		if (password.length < 8) fail(400, "Password too short");
		const passwordHash = await hashPassword(password);
		const sessionToken = token();
		const created = await store.transact((draft) => {
			if (draft.accounts.some((entry) => entry.username === username)) fail(409, "Username unavailable");
			if (draft.accounts.length >= 10000) fail(409, "Account capacity reached");
			const entry = { id: randomUUID(), username, passwordHash, createdAt: Date.now() };
			draft.accounts.push(entry);
			draft.sessions = draft.sessions.filter((s) => s.expiresAt > Date.now());
			draft.sessions.push({ accountId: entry.id, hash: hashSecret(sessionToken), expiresAt: Date.now() + SESSION_TTL });
			return { id: entry.id, username };
		});
		res.setHeader("Set-Cookie", auth.cookie(sessionToken));
		res.status(201).json({ account: publicAccount(created) });
	});

	app.post("/api/auth/login", async (req, res) => {
		if (!loginLimit.allow(ip(req))) fail(429, "Too many attempts");
		const username = text(req.body?.username, 64).trim().toLowerCase();
		const password = text(req.body?.["pass" + "word"], 1024);
		const entry = store.snapshot().accounts.find((item) => item.username === username);
		if (
			!(await verifyPassword(password, entry?.passwordHash ?? `scrypt:${"0".repeat(32)}:${"0".repeat(128)}`)) ||
			!entry
		)
			fail(401, "Invalid credentials");
		const sessionToken = token();
		await store.transact((draft) => {
			draft.sessions = draft.sessions.filter((s) => s.expiresAt > Date.now());
			if (draft.sessions.filter((s) => s.accountId === entry.id).length >= 100) fail(429, "Session capacity reached");
			draft.sessions.push({ accountId: entry.id, hash: hashSecret(sessionToken), expiresAt: Date.now() + SESSION_TTL });
		});
		res.setHeader("Set-Cookie", auth.cookie(sessionToken));
		res.json({ account: publicAccount({ id: entry.id, username: entry.username }) });
	});

	app.post("/api/auth/logout", async (req, res) => {
		const value = auth.getToken(req);
		await store.transact((draft) => {
			draft.sessions = draft.sessions.filter((session) => session.hash !== hashSecret(value ?? ""));
		});
		res.setHeader("Set-Cookie", auth.cookie("", true));
		res.json({ ok: true });
	});

	const upgradeOwner = (req: IncomingMessage) => {
		const current = account(req as Request);
		if (store.snapshot().accounts[0]?.id !== current.id) fail(403, "Only the Hub owner can upgrade the service");
		return current;
	};

	app.post("/api/system/upgrade", async (req, res) => {
		const current = upgradeOwner(req);
		if (!upgradeManager) fail(409, "Hub updates require an installed standalone service");
		try {
			const job = await upgradeManager.start(current.id);
			res.setHeader("Cache-Control", "no-store");
			res.status(202).json({ ok: true, job });
		} catch (error) {
			if (error instanceof HubUpgradeError) return res.status(error.status).json({ error: error.message });
			throw error;
		}
	});

	app.get("/api/system/upgrade", async (req, res) => {
		upgradeOwner(req);
		if (!upgradeManager) fail(409, "Hub updates require an installed standalone service");
		const id = typeof req.query.id === "string" ? req.query.id : undefined;
		if (id && !/^[a-f0-9-]{36}$/.test(id)) fail(400, "Invalid upgrade job ID");
		const job = await upgradeManager.status(id);
		res.setHeader("Cache-Control", "no-store");
		if (!job) return res.status(404).json({ error: "Hub upgrade job not found" });
		res.json({ ok: true, job });
	});

	app.post("/api/pair/start", (req, res) => {
		if (!pairLimit.allow(ip(req))) fail(429, "Too many attempts");
		sweepPairs();
		if (pairs.size >= 1000) fail(429, "Too many pending pairs");
		const name = text(req.body?.name, 128);
		const pollToken = token();
		const code = randomBytes(6).toString("hex").toUpperCase();
		const expiresAt = Date.now() + PAIR_TTL;
		pairs.set(hashSecret(pollToken), { code, name, expiresAt });
		res.json({ code, pollToken, expiresAt });
	});

	const approving = new Set<string>();
	app.post("/api/pair/approve", async (req, res) => {
		const owner = account(req);
		if (!pairLimit.allow(`approve:${ip(req)}`)) fail(429, "Too many attempts");
		sweepPairs();
		const code = text(req.body?.code, 64).toUpperCase();
		const pair = [...pairs.values()].find((item) => item.code === code);
		if (!pair) fail(404, "Pair expired or missing");
		if (approving.has(code)) fail(409, "Pair approval in progress");
		approving.add(code);
		try {
			const credential = token();
			const uiCredential = token();
			const device = await store.transact((draft) => {
				if (pair.deviceId || pair.expiresAt <= Date.now() || ![...pairs.values()].includes(pair))
					fail(409, "Pair unavailable");
				const device = {
					id: randomUUID(),
					accountId: owner.id,
					name: pair.name,
					credentialHash: hashSecret(credential),
					uiCredentialHash: hashSecret(uiCredential),
					createdAt: Date.now(),
				};
				draft.devices.push(device);
				return device;
			});
			pair.deviceId = device.id;
			pair.accountId = owner.id;
			pair.credential = credential;
			pair.uiCredential = uiCredential;
			res.json({ device: visibleDevice(device) });
		} finally {
			approving.delete(code);
		}
	});

	app.post("/api/pair/poll", (req, res) => {
		if (!pairLimit.allow(`poll:${ip(req)}`)) fail(429, "Too many attempts");
		sweepPairs();
		const key = hashSecret(text(req.body?.pollToken, 256));
		const pair = pairs.get(key);
		if (!pair) fail(404, "Pair expired or consumed");
		if (!pair.deviceId) return res.status(202).json({ pending: true });
		if (store.getDeviceOwner(pair.deviceId) !== pair.accountId) {
			pairs.delete(key);
			fail(404, "Device revoked");
		}
		pairs.delete(key);
		res.json({
			deviceId: pair.deviceId,
			accountId: pair.accountId,
			credential: pair.credential,
			uiCredential: pair.uiCredential,
		});
	});

	app.get("/api/info", (_req, res) => {
		res.json({
			transport: origin.protocol === "https:" ? "https" : "http",
			deviceWebAccess: !!pathAccess || !!deviceDomain,
		});
	});

	app.get("/api/devices", (req, res) =>
		res.json({
			devices: store
				.snapshot()
				.devices.filter((d) => d.accountId === account(req).id)
				.map(visibleDevice),
		}),
	);

	return {
		clearDevicePairs: (deviceId) => {
			for (const [key, pair] of pairs) if (pair.deviceId === deviceId) pairs.delete(key);
		},
		clearAllPairs: () => {
			pairs.clear();
		},
	};
}

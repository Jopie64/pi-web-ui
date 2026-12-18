/**
 * 设备中心运行态：桌面设备通道、Bot 注册表/草案、Hub 连接与群路由 worker、
 * 私聊/建 Bot 宿主接线、Bot 记忆维护。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。`mcpProjects` 与 `groupRouterModels`
 * 在组合根里声明于挂载之后，用 getter 注入。
 */
import type { Express } from "express";

import {
	ALL_AGENT_TOOL_ENTRIES,
	effectiveDisabledAgentTools,
	isToolSupportedOnPlatform,
} from "../../../shared/tool-catalog.js";
import { createBotDraftRunner } from "../../bot-draft-runner.js";
import { setBotChatHost } from "../../device-center/bot-chat.js";
import { setAgentBotHost } from "../../device-center/bot-creation-tool.js";
import { createBotDraftStore, normalizeBotDraft } from "../../device-center/bot-drafts.js";
import { startBotMemoryMaintenance } from "../../device-center/bot-memory-scheduler.js";
import { createLocalBotRegistry } from "../../device-center/bots.js";
import { setDeviceCollabService } from "../../device-center/collab-tool.js";
import { createDeviceConnector } from "../../device-center/connector.js";
import { createDeviceDesktop } from "../../device-center/desktop.js";
import { createGroupRouterRuntime } from "../../device-center/group-router-runtime.js";
import { createGroupRouterWorker } from "../../device-center/group-router-worker.js";
import { installLocalDeviceCenter, requestDeviceHub } from "../../device-center/local.js";
import { createDeviceRuntime } from "../../device-center/runtime.js";
import { createGroupRouterModelDirectory } from "../../group-router-models.js";
import type { ClientStateStore } from "../../client-state.js";
import type { McpProjectRuntimeRegistry } from "../../mcp-project-runtime.js";
import type { RequestAuth } from "../request-auth/index.js";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

import type { DeviceLanAccess } from "../../device-center/device-lan-access.js";

export interface DeviceCenterRuntimeDeps {
	deviceLanAccess: DeviceLanAccess;
	app: Express;
	getAuthToken: () => string;
	tokenOk: RequestAuth["tokenOk"];
	dataDir: string;
	cwd: string;
	sharedStateStore: ClientStateStore;
	getMcpProjects: () => McpProjectRuntimeRegistry;
	getGroupRouterModels: () => ReturnType<typeof createGroupRouterModelDirectory>;

	allowHosts: string[];
	allowOrigins: string[];
	port: number;
}

export async function createDeviceCenterRuntime(deps: DeviceCenterRuntimeDeps): Promise<{
	deviceDesktop: ReturnType<typeof createDeviceDesktop>;
	deviceBots: Awaited<ReturnType<typeof createLocalBotRegistry>>;
	deviceBotDrafts: ReturnType<typeof createBotDraftStore>;
	deviceCenter: Awaited<ReturnType<typeof installLocalDeviceCenter>>;
}> {
	const {
		app,
		getAuthToken,
		tokenOk,
		dataDir,
		cwd,
		sharedStateStore,
		getMcpProjects,
		getGroupRouterModels,
		deviceLanAccess,
		allowHosts,
		allowOrigins,
		port,
	} = deps;

	const deviceDesktop = createDeviceDesktop({
		app,
		dataDir,
		authorize: (req) => !getAuthToken() || tokenOk(req),
	});
	const deviceBots = await createLocalBotRegistry(dataDir);
	const deviceBotDrafts = createBotDraftStore(dataDir);
	const deviceCenter = await installLocalDeviceCenter({
		app,
		dataDir,
		bots: deviceBots,
		botDrafts: deviceBotDrafts,
		// 一句话建 Bot：一次模型调用产出草案，创建仍由人在面板上确认。
		// 模型/思考强度**每次现取**：设置 →「智能体」里可以单独指定，不指定则跟随本机默认模型。
		draftBotFromRequest: createBotDraftRunner({
			agentDir: getAgentDir(),
			cwd: cwd || dataDir,
			model: () => {
				const settings = sharedStateStore.getSettingsSnapshot("");
				return settings.botDraftModel ?? sharedStateStore.getDefaultModel("pi");
			},
			thinking: () => sharedStateStore.getSettingsSnapshot("").botDraftThinking,
			allowedTools: new Set(
				ALL_AGENT_TOOL_ENTRIES.map((tool) => tool.name).filter((name) => isToolSupportedOnPlatform(name)),
			),
			create: (input, createdBy) => deviceBotDrafts.create(input, createdBy),
		}),
		allowHosts,
		// dev 的 Vite 代理（页面 origin ≠ 后端 Host）由这里显式放行；生产反向代理通常同源。
		allowOrigins,
		lanAccess: deviceLanAccess,
		getGlobalPromptOverrides: () => sharedStateStore.getSettings("").promptOverrides,
		botCatalog: {
			defaultCwd: cwd,
			dataDir,
			models: async (signal) => {
				signal.throwIfAborted();
				const models = await getGroupRouterModels().listGroupRouterModels(signal);
				signal.throwIfAborted();
				return models;
			},
			projects: () => sharedStateStore.getRecentProjects(""),
			defaultModel: () => sharedStateStore.getDefaultModel("pi"),
			defaultTools: () => {
				const disabled = new Set(effectiveDisabledAgentTools(sharedStateStore.getSettingsSnapshot("")));
				return ALL_AGENT_TOOL_ENTRIES.filter(
					(tool) => !disabled.has(tool.name) && isToolSupportedOnPlatform(tool.name),
				).map((tool) => tool.name);
			},
			peekMcpBridge: (bridgeCwd) => getMcpProjects().peekBridge(bridgeCwd),
		},
		async connect(config, syncBots) {
			const localOrigin = `http://127.0.0.1:${port}`;
			const runtime = createDeviceRuntime({
				config,
				localOrigin,
				localAuthToken: getAuthToken(),
				dataDir,
				bots: deviceBots,
			});
			setDeviceCollabService(runtime.collabService);
			const connector = createDeviceConnector({
				hubUrl: config.hubUrl,
				deviceId: config.deviceId,
				credential: config.credential,
				localOrigin,
				localAuthToken: getAuthToken(),
				recovery: runtime.recovery,
				reportOutbox: runtime.reportOutbox,
				onTask: runtime.onTask,
				onSteer: (taskId, text) => runtime.steerTask(taskId, text),
				onInteractionAnswer: (answer) => runtime.answerTaskInteraction(answer.taskId, answer.attemptId, answer),
				onConnect: syncBots,
				onCommand: async (action, payload, signal) => {
					if (action === "group_router_models") {
						const models = await getGroupRouterModels().listGroupRouterModels(signal);
						return {
							models: models.map((model) => ({
								...model,
								id: model.id.startsWith(`${model.provider}/`) ? model.id.slice(model.provider.length + 1) : model.id,
							})),
						};
					}
					return runtime.onCommand(action, payload, signal);
				},
				onDisconnect: () => {
					void runtime
						.onDisconnect()
						.catch(() => console.warn("[device-center] Task stop was not confirmed; project remains locked"));
				},
			});
			const routerAbort = new AbortController();
			const routerConfig = { ...config };
			const routerRuntime = createGroupRouterRuntime({
				getModelRuntime: (signal) => getGroupRouterModels().getGroupRouterModelRuntime(signal),
			});
			const routerWorker = createGroupRouterWorker({
				request: (path, method, body) =>
					requestDeviceHub(routerConfig, path, method, body, { signal: routerAbort.signal }),
				run: (job, context, signal) => routerRuntime.runGroupRouter({ job, context, signal }),
			});
			routerWorker.start();
			return {
				isConnected: connector.isOnline,
				runtime,
				async close() {
					routerWorker.close();
					routerAbort.abort();
					setDeviceCollabService(undefined);
					connector.close();
					await runtime.close();
				},
			};
		},
	});

	// Bot 记忆的日常维护：24h 一轮，定时器按 ≤6h 分片（红线），进程退出不阻塞。
	const botMemoryMaintenance = startBotMemoryMaintenance({
		dataDir,
		bots: deviceBots,
		onError: (botId, error) => console.warn(`[agent-bot] memory maintenance failed for ${botId}`, error),
	});
	void botMemoryMaintenance;

	// 一句话创建：模型只能写草案，落库由人在界面确认（见 bot-drafts.ts 的批准语义）。
	setBotChatHost({
		// 私聊 = 普通对话 + Bot 身份：会话创建/恢复时按 id 回到本机 Bot 注册表取当前配置。
		// 走 `list()` 而不是 `get()`：注册表是懒加载的（首次 list 才读盘），
		// `get()` 在加载前会给出 undefined，那会把"还没加载"误判成"Bot 不存在"。
		resolve: async (botId) => (await deviceBots.list()).find((bot) => bot.id === botId),
		dataDir,
		isBusy: (botId) => deviceBots.busy(botId),
		// 私聊回合与群任务共用同一把租约：同一 Bot 不并发（任务侧遇 BOT_BUSY 会有界等待）。
		acquireLease: (botId) => deviceBots.acquire(botId),
	});

	setAgentBotHost({
		draft: async (input) => {
			const allowed = new Set(ALL_AGENT_TOOL_ENTRIES.map((tool) => tool.name));
			return deviceBotDrafts.create(normalizeBotDraft(input, allowed, "model"), "model");
		},
		list: () => deviceBotDrafts.list(),
		cancel: (id) => deviceBotDrafts.discard(id),
	});

	return { deviceDesktop, deviceBots, deviceBotDrafts, deviceCenter };
}

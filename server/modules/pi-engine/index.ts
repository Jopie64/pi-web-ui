/**
 * pi 内核引擎（CoreEngine）的装配面：从 server/index.ts 抽出（Phase 2 组合根收窄）。
 *
 * 依赖由组合根注入；`PiEngineDeps` 暂定义在组合根，后续按
 * design/2026-12-17-pi-engine-module.md 分组收敛。`self` 是运行时读回单例，
 * 不得按值解构。
 */
import { join } from "node:path";
import { CoreEngine } from "../../core/runtime/app/core-engine.js";
import type { ServerLang } from "../../i18n.js";
import type { EngineService } from "../../core/runtime/engine-service.js";
import * as compactionSidecar from "../../compaction-state.js";
import { getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import { createCoreModelAdmin } from "../../core-model-adapter.js";
import { TerminalManager } from "../../terminals.js";
import { createCoreTerminalBash } from "../../core-terminal-bash-adapter.js";
import { createRemoteSdkOperations, getGlobalRemoteSshService } from "../../remote-ssh-service.js";
import { createCoreSettingsAdapter } from "../../core-settings-adapter.js";
import { createCoreSlashCommands } from "../../core-commands-adapter.js";
import { createCoreAttachments } from "../../core-attachments-adapter.js";
import { createCoreFiles } from "../../core-files-adapter.js";
import { createCoreScmCommitMessage } from "../../core-scm-adapter.js";
import { createCoreBackground } from "../../core-background-adapter.js";
import { createCorePlugins } from "../../core-plugin-adapter.js";
import { createCorePluginToolSync } from "../../core-plugin-tool-sync-adapter.js";
import { createCoreWorkspace } from "../../core-workspace-adapter.js";
import { createCoreSandbox } from "../../core-sandbox-adapter.js";
import { createCoreWorktree } from "../../core-worktree-adapter.js";
import { createCoreNativeCli, asCoreNativeCliTerminals } from "../../core-native-cli-adapter.js";
import { createCoreBotChat } from "../../core-bot-adapter.js";
import { createCoreChatModePort } from "../../core-chat-mode-adapter.js";
import { createCoreGoalRunPort } from "../../core-goal-run-adapter.js";
import { createCorePresetTranscriptPort } from "../../core-preset-adapter.js";
import { createCoreToolInfoAdapter } from "../../core-tool-info-adapter.js";
import { createCoreQuickAskAdapter } from "../../core-quick-ask-adapter.js";
import {
	hasActiveSubagentRun,
	hasPendingWaitSubscription,
	hasRunningBackgroundTask,
} from "../../wait-subscription-scan.js";
import { getLiveLspDiagnostics, makeLspTool } from "../../lsp-tool.js";
import { makeEditToolDefinition } from "../../edit-tool.js";
import { makeScheduleTool } from "../../schedule-agent-tool.js";
import { makePresentFilesTool } from "../../present-files-tool.js";
import { makeSkillTool } from "../../skill-tool.js";
import { makeBrowserScriptTool } from "../../browser-script-tool.js";
import { makeBrowserDesignTool } from "../../browser-design-tool.js";
import { makeClaimFilesTool, claimBriefingText, refreshClaimsForTurn } from "../../claim-files-tool.js";
import { extractTouches } from "../../conversation-touches.js";
import { makeObsRecallTool } from "../../obs-recall-tool.js";
import { makeCompactContextTool, buildCompactionInstructions } from "../../compact-context-tool.js";
import { makeDecideTool } from "../../decision-service.js";
import { completeWithIsolatedSession } from "../../plugin-llm.js";
import { makeCanvasTool } from "../../canvas/canvas-agent-tool.js";
import { makeEnginePluginTool } from "../../engine-plugin-tool.js";
import { workspaceScopeForCwd } from "../../memory/index.js";
import { makeMemoryTool } from "../../memory/tools.js";
import { makeWorktreeTool } from "../../worktree-tool.js";
import { runWorkspaceCommand } from "../../workspace-queue.js";
import { makeSandboxTool } from "../../sandbox-tool.js";
import { makeMcpManageTool } from "../../mcp-agent-tool.js";
import { createMcpManageToolHost } from "../../mcp-manage-host.js";
import { makePhoneTool } from "../../phone-tool.js";
import { createCoreEnginePermissionMode } from "../../core-engine-extras-adapter.js";
import type { EngineId, ServerMessage } from "../../../shared/protocol.js";
import type { AcpEnginePool } from "../engine-pool/index.js";
import type { BackgroundTaskService } from "../../background-task-service.js";
import type { ClaimStore } from "../../claim-store.js";
import type { ClientStateStore } from "../../client-state.js";
import type { CoreUiBridges } from "../../core-ui-bridge-adapter.js";
import type { PendingCheckpointStorePort } from "../../core/runtime/app/manual-compaction.js";
import type { HeadlessBrowserFallback } from "../../headless-browser.js";
import type { MarkerService } from "../../marker-service.js";
import type { McpProjectRuntimeRegistry } from "../../mcp-project-runtime.js";
import type { MemoryService } from "../../memory/service.js";
import type { SandboxManager } from "../../sandbox-service.js";
import type { SchedulerStore } from "../../scheduler-tasks.js";
import type { SkillCatalogEntry } from "../../skill-tool.js";
import type { WebUIContext } from "../../webui-context.js";
import type { CoreEngineOptions } from "../../core/runtime/app/core-engine-options.js";

/** 装配面：只有组合根持有的有状态实例/运行时读回；纯函数与类由本模块直接 import 下层单源。 */
export interface PiEngineDeps {
	cwd: string;
	self: () => EngineService | null;
	appVersion: () => string;
	headlessBrowser: HeadlessBrowserFallback;
	backgroundTasks: BackgroundTaskService;
	sharedStateStore: ClientStateStore;
	markerServiceFor: (
		clientId: string,
		sinks: { emit: (msg: ServerMessage) => void; isDisposed: () => boolean; lang: () => ServerLang },
	) => MarkerService;
	markerServices: Map<string, MarkerService>;
	DATA_DIR: string;
	mcpProjects: McpProjectRuntimeRegistry;
	compactionSidecar: typeof compactionSidecar;
	pendingCheckpointStore: PendingCheckpointStorePort;
	piSandboxManager: SandboxManager;
	allParallelProjectPeers: (
		cwd: string,
		excludeConvId?: string,
		excludeClientId?: string,
		skipService?: EngineService | null,
	) => Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }>;
	coreUiBridges: CoreUiBridges;
	coreWebUiOf: (
		clientId: string,
		send?: (msg: ServerMessage) => void,
		context?: { activeConversationId: () => string | null },
	) => WebUIContext;
	coreWebUis: Map<string, WebUIContext>;
	scheduler: SchedulerStore;
	skillCatalogFor: (clientId: string, cwd: string) => SkillCatalogEntry[];
	claimStore: ClaimStore;
	memoryService: MemoryService;
	resolveClientEngine: (clientId: string) => EngineId;
	acpPool: AcpEnginePool;
	externalSubagents?: CoreEngineOptions["externalSubagents"];
	conversationDelivery?: CoreEngineOptions["conversationDelivery"];
}

export function createPiEngine(deps: PiEngineDeps): EngineService {
	const {
		cwd: CWD,
		self,
		appVersion,
		headlessBrowser,
		backgroundTasks,
		sharedStateStore,
		markerServiceFor,
		markerServices,
		DATA_DIR,
		mcpProjects,
		compactionSidecar,
		pendingCheckpointStore,
		piSandboxManager,
		allParallelProjectPeers,
		coreUiBridges,
		coreWebUiOf,
		coreWebUis,
		scheduler,
		skillCatalogFor,
		claimStore,
		memoryService,
		resolveClientEngine,
		acpPool,
		externalSubagents,
		conversationDelivery,
	} = deps;
	return new CoreEngine(CWD, {
		...(conversationDelivery ? { conversationDelivery } : {}),
		// `serviceStatus().version`（`keel server status` 的「版本」行）= keel 自身版本，
		// 与通用引擎（`UniversalService` 的 `getAppVersion()`）同一语义；SDK 版本另有 `piVersion`。
		version: appVersion(),
		externalSubagents,
		agentDir: getAgentDir(),
		headlessPageCall: (req, signal) => headlessBrowser.handle(req, signal),
		onClientAdopted: (oldId, newId) => backgroundTasks.rebindClient(oldId, newId),
		// 设置/项目/模型记忆的唯一写者：进程里共用这一份（两套实例写同一个文件会互相覆盖）。
		stateStore: sharedStateStore,
		modelAdmin: (sinks) =>
			createCoreModelAdmin({
				agentDir: getAgentDir(),
				...sinks,
				extraProviderIds: () =>
					(self() as { registeredProviderIds?: () => string[] } | null)?.registeredProviderIds?.() ?? [],
			}),
		// 远程工作区里的内置工具要用 SSH/SFTP：传入 cwd 可能是 ssh:// URI 或含 .pi-remote-uri 的本地镜像目录。
		terminalManager: ({ emit, cwd, lang }) => new TerminalManager(emit, cwd, lang),
		// 终端接管 bash：设置开着时 bash 走可见终端（宿主真实现 `server/terminals.ts`）。
		// 这段接线一度随 `agent-service` 一起丢失，设置/preset/UI 成了空开关；这里接回。
		terminalBash: createCoreTerminalBash({
			getSettings: (clientId) => sharedStateStore.getSettingsSnapshot(clientId),
		}),
		remoteOpsOf: (cwd) => createRemoteSdkOperations(cwd) ?? undefined,
		settingsFrame: (sinks) =>
			createCoreSettingsAdapter({
				...sinks,
				stateStore: sharedStateStore,
				// 与回合收口共用同一份（否则「教」和「执行」各持一份状态，开关改了不生效）。
				markers: markerServiceFor(sinks.clientId, {
					emit: sinks.emit,
					isDisposed: sinks.isDisposed,
					lang: () => sinks.lang.get(),
				}),
			}),
		// 行内暗号执行端：回合收口递最后一轮 assistant 原文，`conv:rename` / `notify` 真正落地。
		markers: (sinks) => {
			const service = markerServiceFor(sinks.clientId, sinks);
			return {
				onTurnSettled: (conversationId, textOf) => {
					const text = textOf();
					if (!text || !text.includes("[[")) return;
					void service.handleAssistantText(conversationId, text);
				},
				actionsOf: (conversationId) => service.getActionSuggestions(conversationId) ?? null,
				dispose: () => {
					markerServices.delete(sinks.clientId);
				},
			};
		},
		slashCommands: (sinks) => createCoreSlashCommands(sinks),
		// 附件：解析 / 落盘 / `<file>` 旁注全在宿主 `server/attachments.ts`，内核只交端口。
		attachments: () => createCoreAttachments(),
		files: (sinks) => createCoreFiles(sinks),
		// SCM 提交信息：git 采集与一次独立推断都在宿主叶子（`server/scm-commitmsg.ts`），
		// 模型运行时 / 凭证 / 提示词口径全归宿主；内核只转发并回一帧。
		scmCommitMessage: (sinks) =>
			createCoreScmCommitMessage({ agentDir: getAgentDir(), stateStore: sharedStateStore, ...sinks }),
		// 后台任务面：面板（端口/插件/job 行）由 `createBackgroundPanel` 统一装配，
		// 人操作（起脚本 / 重启 / 停 job）与工具面注册表都走宿主共享服务 —— 切引擎不丢任务。
		background: (sinks) => createCoreBackground({ ...sinks, tasks: backgroundTasks }),
		plugins: (sinks) =>
			createCorePlugins({
				...sinks,
				agentDir: getAgentDir(),
				dataDir: DATA_DIR,
				// 只交 SDK 版本：webui 行的 keel 自身版本由适配器自己取（issue #1095）。
				piSdkVersion: VERSION,
				mcpProjects: () => mcpProjects,
			}),
		mcpProjects: () => mcpProjects,
		// 插件工具「装进已开会话」：SDK 的会话工具表只能创建期组，就地刷新要用宿主那份
		// `syncPluginToolsIntoSession`（`server/plugins.ts` 的单源，不在这里重写一遍）。
		pluginToolSync: () => createCorePluginToolSync(),
		// 压缩 sidecar（#1042）：内核只认 mark / finish / consume 三件事，落盘与原子写都在
		// `server/compaction-state.ts`，别在别处再写一份。
		compactionMarker: {
			mark: async (file, state) => {
				await compactionSidecar.mark(file, state);
			},
			finish: (file) => {
				compactionSidecar.finish(file);
			},
			consume: (file) => compactionSidecar.consumeInterrupted(file),
		},
		// 待执行压缩正文的 sidecar：`compact_context` 登记时落一份，重启后打开会话读回来补做。
		// 进程单例（按 sessionFile 落盘），所以只建一份。
		pendingCheckpoint: pendingCheckpointStore,
		workspaceHost: () => createCoreWorkspace({ dataDir: DATA_DIR }),
		sandbox: (sinks) => createCoreSandbox({ dataDir: DATA_DIR, manager: piSandboxManager, ...sinks }),
		worktree: () => createCoreWorktree(),
		// 原生 CLI：内核只持有账（身份 / 标题 / 归属），PTY / hook / 转录 / 状态 / 标题写回都在
		// `server/native-cli-host.ts`（老树抽出来的单源叶子两边共用），这里只把宿主那几件事递进去。
		nativeCli: (sinks) =>
			createCoreNativeCli({
				dataDir: DATA_DIR,
				terminalOf: (id, cwd) => asCoreNativeCliTerminals(sinks.terminalOf(id, cwd)),
				emit: (msg) => sinks.emit(msg),
				publish: () => sinks.publish(),
				refreshSessions: () => sinks.refreshSessions(),
				renameConversation: (id, title) => sinks.renameConversation?.(id, title),
				inheritModel: (preset) => sinks.inheritModel(preset),
				// 手机不在浏览器里：四种 CLI 事件沿用老实现那条引擎级通知通道。
				notify: (input) => sinks.notifyMobile?.(input),
				remoteService: () => getGlobalRemoteSshService(),
			}),
		// Bot 私聊：本机注册表与私聊转录锚点都是宿主叶子，`agentDir` 只有组合根知道。
		bots: () => createCoreBotChat({ agentDir: getAgentDir() }),
		// 模式开关：转录条目（重启后恢复）/ 写工具门禁 / 提示词重载三处都要 SDK 会话句柄，适配器归宿主。
		chatMode: (sinks) => createCoreChatModePort(sinks),
		// 目标运行：执行 / 审查对话 + 逐轮评估全在宿主适配器里，偏好读同一份 `client-state`。
		goalRun: (sinks) => createCoreGoalRunPort({ sinks, stateStore: sharedStateStore }),
		// 权限预设条目：与模式开关同一棵树（转录里的 `permission/preset`），写侧归宿主。
		presetTranscript: (sinks) => createCorePresetTranscriptPort(sinks),
		// 工具信息：提示词覆盖表与载荷截断在宿主（内核只投影哪条工具、默认文案、是否活动）。
		toolInfo: (sinks) => createCoreToolInfoAdapter(sinks),
		// 随手问：转录摘取与磁盘历史读都在宿主叶子里，内核只解析会话。
		quickAsk: () => createCoreQuickAskAdapter(),
		externalParallelPeers: (cwd, excludeConvId, excludeClientId) =>
			allParallelProjectPeers(cwd, excludeConvId, excludeClientId, self()),
		// UI 桥：装 pi CLI 的进程归宿主，探针真值读宿主环境（`env.piConfigured` / `piAgentInstalled`）。
		uiBridge: (clientId, send, context) =>
			coreUiBridges.portOf(clientId, coreWebUiOf(clientId, send, context), () => {
				coreWebUis.delete(clientId);
			}),
		// 换活动对话时「保留还是退役」里只有宿主知道的几项（老 shouldRetainActive 同一条口径）：
		// 三份扫描都读 PI_SUBAGENTS_TEMP_ROOT 下的运行态账，内核不认这个目录布局。
		retainEvidence: (_clientId, conv) => ({
			hasActiveSubagentRun: hasActiveSubagentRun({ sessionId: conv.meta.sessionFile }),
			hasPendingWake: hasPendingWaitSubscription({ sessionId: conv.meta.sessionFile }),
			hasRunningBackgroundTask: hasRunningBackgroundTask({
				cwd: conv.meta.cwd,
				sessionFile: conv.meta.sessionFile,
			}),
		}),
		// 截断历史（编辑重问 / 重新生成）前，把被丢弃分支里真实创建过、还没启动的定时任务取消掉（#966）。
		// 调度存储只有宿主这一份：`cancelUnstartedFromCalls` 自己负责「先落盘、后 commit」的顺序。
		// 不接的后果：一条被用户编辑掉的 prompt 里建的 `schedule` 任务还会照旧触发。
		cancelDiscardedSchedules: async (input) => {
			await scheduler.cancelUnstartedFromCalls(input.sessionFile, input.toolCallIds, input.commit);
		},
		// LSP：客户端/语言服务器子进程全在宿主叶子 `server/lsp-tool.ts`（内核不 spawn）。
		// `patch` 的实时诊断与 `lsp` 工具本体都从这里进去；没装语言服务器时诊断返回 null（老口径：尽力而为）。
		lsp: {
			liveDiagnostics: (absPath, cwd) => getLiveLspDiagnostics(absPath, cwd),
			tool: ({ cwd, lang }) => makeLspTool({ cwd, lang }),
		},
		// 定义归宿主的工具（内核只决定「挂给哪个对话」）：实现在宿主叶子里。
		hostTools: {
			// 带 `soft` 参数的 `edit` 覆盖（`edit-tool.ts` 在宿主叶子）：内核不反向 import 宿主，走 `hostTools` 端口进 `customTools`。
			editTool: ({ cwd, lang }) => makeEditToolDefinition(cwd, () => lang() as ServerLang),
			// 定时任务：调度存储 / cron 解析 / 投递策略全在宿主叶子。
			// `scheduler` 在模块末尾才构造（统一由 backgroundExecutors boot），所以这里只能延迟读：
			// 工具执行期它一定已经在了（建会话 / 跑工具都晚于模块初始化）。
			schedule: ({ cwd, conversationId, sessionFile, botId, lang }) =>
				makeScheduleTool(
					{
						store: () => scheduler,
						cwd: () => cwd,
						activeConversationId: () => conversationId,
						...(botId ? { botId: () => botId } : {}),
						// 标准引擎就是 pi：无头执行落回 pi（与工具桥接那边同一口径）。
						engine: () => "pi",
						// 转录里登记过的 schedule 调用要被历史截断/丢弃时能取消（老 #966 口径）。
						executionSource: () => ({ cwd, conversationId, sessionFile: sessionFile?.() ?? "" }),
					},
					conversationId,
					lang as () => ServerLang,
				),
			// 把文件/图片呈现给用户（与桥接共用同一个工具定义）。
			presentFiles: ({ cwd, lang }) => makePresentFilesTool(cwd, { getLang: lang as () => ServerLang }),
			// 技能：目录来自磁盘发现，减去该客户端设置里禁用的那些；会话有技能白名单时再按白名单过滤。
			skill: ({ cwd, clientId, lang, agentProfile }) => {
				return makeSkillTool(
					{
						listSkills: () => {
							const all = skillCatalogFor(clientId, cwd);
							const profile = agentProfile?.();
							const allowed = Array.isArray(profile?.skills) ? new Set(profile.skills) : undefined;
							return allowed ? all.filter((skill) => allowed.has(skill.name)) : all;
						},
					},
					lang as () => ServerLang,
				);
			},
			// 浏览器两件（定义在宿主）：与内核的 `browser_page` 共用同一支 pageCall。
			browserScript: ({ conversationId, lang }, pageCall) => makeBrowserScriptTool({ pageCall, lang }, conversationId),
			browserDesign: ({ conversationId, lang }, pageCall) => makeBrowserDesignTool({ pageCall, lang }, conversationId),
			// 并行认领表：认领表是全局单源（跨对话/跨引擎互斥），一个实例给所有引擎共用。
			claimFiles: ({ cwd, conversationId, title, lang }) =>
				makeClaimFilesTool(
					{ cwd: () => cwd, self: () => ({ convId: conversationId, title }), store: () => claimStore },
					lang as () => ServerLang,
				),
			// 认领表的读侧出口：每轮开工前把「这个项目里别人认领了什么 + 当前并行运行者」交给内核，
			// 由内核在**本轮用户消息之后**投放成持久旁注（位置与去重见 `contracts/turn-context.ts`）。
			// 无并行且无他人认领 = 返回 undefined（零上下文开销）。
			claimReminder:
				({ clientId, cwd, conversationId, title }) =>
				(input) => {
					const parallelOn = sharedStateStore.getSettings(clientId)?.parallelReminderEnabled !== false;
					const peers = parallelOn ? allParallelProjectPeers(cwd, conversationId, clientId) : [];
					return claimBriefingText({
						cwd,
						self: { convId: conversationId, title },
						// 新一轮开始 = 本对话上一轮已结束：先放掉它留下的认领，再读表。
						claims: refreshClaimsForTurn(claimStore, cwd, conversationId),
						peers,
						touches: () => extractTouches(input.messages as never),
					});
				},
			// 取回被上下文打包层外置的工具输出：objects 目录在 agentDir/sessions 下，路径只有宿主知道。
			obsRecall: ({ sessionFile }) => makeObsRecallTool({ sessionsDir: join(getAgentDir(), "sessions"), sessionFile }),
			// 系统级决策模型工具（支持单条与 codemode 批量判定）。
			decide: ({ clientId, cwd }) =>
				makeDecideTool({
					settings: () => {
						const s = sharedStateStore.getSettings(clientId);
						return {
							decisionProvider: s?.decisionProvider,
							decisionModel: s?.decisionModel,
							decisionEndpoint: s?.decisionEndpoint,
							decisionApiKey: s?.decisionApiKey,
						};
					},
					completeLlm: (req) => completeWithIsolatedSession({ cwd, agentDir: getAgentDir() }, req),
				}),
			// 模型主动压缩：指令文本归宿主（压缩保留规范也在这里），排队与执行归内核。
			compactContext: ({ conversationId, lang }, sink) =>
				makeCompactContextTool(
					{
						conversationId: () => conversationId,
						getContextStats: () => sink.stats(),
						scheduleCompaction: (pending) =>
							sink.enqueue({
								instructions: buildCompactionInstructions(pending.focus, pending.summary),
								focus: pending.focus,
								...(pending.keepRecentTokens === undefined ? {} : { keepRecentTokens: pending.keepRecentTokens }),
								...(pending.summary ? { summary: pending.summary } : {}),
								// 工具路径必定续接：模型是按用户命令压的，不该因为压缩把活干到一半停在那个 checkpoint。
								resume: true,
							}),
					},
					lang as () => ServerLang,
				),
			// 画布流水线编辑：runtime / broadcaster 已在模块里设好，工具只认 dataDir 与 cwd。
			canvas: ({ cwd, lang }) => makeCanvasTool({ dataDir: DATA_DIR, getCwd: () => cwd }, lang as () => ServerLang),
			// 引擎自带插件行（DSH profile）：组合树读 dsh 自己的 home，覆盖层写 dataDir；
			// 「装包」不在这里——`dsh plugin --profile acp add <pkg>` 仍归人（供应链动作）。
			enginePlugin: ({ lang }) => makeEnginePluginTool({ dataDir: () => DATA_DIR }, lang as () => ServerLang),
			// 全局持久化记忆：共享进程单例 memoryService，按工作区自动派生 scope，默认联合检索工作区+全局。
			memory: ({ cwd, conversationId, readOnly }) => {
				const wsScope = workspaceScopeForCwd(cwd);
				return makeMemoryTool(memoryService, {
					defaultScope: wsScope,
					defaultScopes: [wsScope, "global"],
					readOnly: Boolean(readOnly),
					caller: {
						kind: "agent",
						id: conversationId,
						allowedScopes: ["global", wsScope],
					},
				});
			},
			// Git 工作树：切工作树 = 换工作区；排队复用 wire 层同一条队列（`runWorkspaceCommand`）。
			worktree: ({ clientId, lang }) => {
				const cs = self()?.get(clientId);
				if (!cs) return undefined;
				return makeWorktreeTool(
					{
						getCwd: () => cs.cwd,
						setCwd: (path) => runWorkspaceCommand(cs, () => cs.setCwd(path)),
						onWorktreeChanged: async () => {
							await cs.refreshWorktreeInfo?.();
						},
					},
					lang as () => ServerLang,
				);
			},
			// 受管沙盒：注册表 / 隔离目录与内核的 `SandboxPort` 共用 `piSandboxManager` 同一实例。
			sandbox: ({ clientId, conversationId, lang, askApproval }) => {
				const cs = self()?.get(clientId);
				if (!cs) return undefined;
				return makeSandboxTool(
					{
						sandboxes: piSandboxManager,
						getCwd: () => cs.cwd,
						setCwd: (path) => runWorkspaceCommand(cs, () => cs.setCwd(path)),
						onSandboxesChanged: async () => {
							await cs.pushProjects();
							cs.flushSnapshot();
						},
						...(askApproval ? { askApproval } : {}),
						getConversationId: () => conversationId,
						resetSandbox: (target) => piSandboxManager.reset(target),
						destroySandbox: (target) => piSandboxManager.destroy(target),
						applySandboxToSource: (target, revision) => piSandboxManager.applyToSource(target, revision),
					},
					lang as () => ServerLang,
				);
			},
			// MCP 配置：pi 自己的连接域与 mcp.json；写完后让会话重载并广播。
			mcpManage: ({ clientId, cwd, lang }) => {
				const cs = self()?.get(clientId);
				if (!cs) return undefined;
				return makeMcpManageTool(
					createMcpManageToolHost({
						agentDir: getAgentDir(),
						dataDir: DATA_DIR,
						cwd,
						bridge: () => mcpProjects.peekBridge(cwd),
						prepare: () => mcpProjects.prepare(cwd),
						reload: (scope) => mcpProjects.reload(cwd, scope),
						afterChange: () => cs.reloadMcp?.(),
					}),
					lang as () => ServerLang,
				);
			},
			// 手机操控：发起端由内核的 UI 桥挂起表递进来（与 `browser_page` 共用跨客户端路由）。
			phone: ({ conversationId }, phoneCall) => makePhoneTool({ phoneCall }, conversationId),
		},
		enginePermissionMode: (sinks) =>
			createCoreEnginePermissionMode({
				clientId: sinks.clientId,
				engine: () => resolveClientEngine(sinks.clientId),
				session: () => acpPool.get("claude")?.get(sinks.clientId),
			}),
	});
}

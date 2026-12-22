import { resolve } from "node:path";
import { CoreEngineNotReadyError } from "../../contracts/core-engine-errors.js";
import type { ConversationId } from "../../contracts/ids.js";
import type { Conversation, ConversationRegistry } from "../../kernel/conversation/index.js";
import { restoreWorkspaceUriFromSessionDir } from "../../remote-workspace.js";
import { readCwdFromSessionHeader } from "../../session-search.js";
import type { RebindFrames, RebindRequest, RebindResult } from "./rebind.js";

export interface SessionEntityOptions {
	registry: ConversationRegistry<Conversation>;
	/** 重绑原语（`rebindSession` 绑定上下文后的调用口）；缺省 = 该能力未接。 */
	rebind?: (request: RebindRequest) => Promise<RebindResult>;
	/**
	 * 切到**已经开着**的对话时的腾位口（老 `switchConversation` → `displaceActive`）：
	 * 装配层接 `displacePrevious(rebindCtx, conversation)`。缺省 = 不腾位（旧对话原封不动留着）。
	 */
	displace?(conversation: Conversation): void;
	/**
	 * 标记「用户真的用过它」（老 `switchSession` 里的 `conv.promptedSinceActive = true`）：
	 * 保留判据靠它，否则切回已打开的对话时窗口要从盘上重开。
	 */
	markPrompted?(conversationId: ConversationId): void;
	frames: RebindFrames;
	/** 当前工作区：转录 header 里读不出 cwd 时用它兜底。 */
	cwd(): string;
	/** 允许打开哪些转录（缺省 fail-closed：一律拒绝）。装配层按 `agentDir/sessions` 注入。 */
	isAllowedPath?(path: string): boolean;
	/** 已开会话的 `sessionId`（客户端可以只给 id 不给路径）。 */
	openSessionIdOf?(conversationId: string): string | undefined;
	/**
	 * 打开成功后把「历史根 = 这份转录所在目录」交给出帧层。
	 * **必须带转录自己归属的 cwd**（不是「当前打开的项目」）：历史根是按项目 key 存的一次写入就永久生效，
	 * 拿当前 cwd 记账等于「在 A 项目里打开一份 B 的转录」，A 的历史根从此被改写成 B 的目录。
	 */
	noteSessionFile?(file: string | undefined, cwd?: string): void;
	notice(level: "info" | "warning" | "error", text: string, textEn: string): void;
	/** 跨客户端会话占用查询：避免双写或误判 */
	/** 占用者身份 + 状态：`clientId` / `conversationId` 是用来发起自动过户的（issue #567）。 */
	findSessionOwner?: (
		sessionFile: string,
	) => { title: string; isStreaming: boolean; clientId: string; conversationId: string } | undefined;
	/**
	 * 「这条对话在另一处开着」→ 把本页附着为共享可写视图（不迁移对话所有权、不新开写者）。
	 * 缺省 = 不做共享附着，退回旧的提示/占用保护。
	 */
	attachSharedConversation?(owner: {
		clientId: string;
		conversationId: string;
		title: string;
		isStreaming: boolean;
	}): Promise<boolean>;
	/** 进度帧（客户端据此收起切换蒙层）：`done` 才落定，`error` 明确失败。 */
	progress?(kind: "cwd" | "session", target: string, phase: "done" | "error", text: string, textEn: string): void;
}

export interface SessionEntityHandlers {
	switchSession(path: string, sessionId?: string, independent?: boolean): Promise<void>;
	/**
	 * 换活动对话前的腾位（老 `displaceActive`）：保留（记进运行列表）/ 否则退役并释放。
	 * `switchSession` 的复用路径已经在内部走它；`switchConversation` / `new_chat` 也要走同一份。
	 */
	displace(conversation: Conversation): void;
}

/** 会话 header 里的真实 cwd（远程工作区 URI 会先还原）；读不出来就用当前工作区兜底。 */
async function ownerCwdOf(sessionFile: string, fallback: string): Promise<string> {
	try {
		const headerCwd = restoreWorkspaceUriFromSessionDir((await readCwdFromSessionHeader(resolve(sessionFile))) ?? "");
		return headerCwd || fallback;
	} catch {
		return fallback;
	}
}

/**
 * 会话实体入口：`switchSession`（打开一份转录并把工作区切过去）。
 *
 * 它与 `setCwd` / 换工作树 / 沙盒共用同一个重绑原语，区别只在「目标从哪来」：
 * 换目录看路径，切会话看转录 header 里的 cwd。`independent` 是客户端的「常驻行」提示，
 * 内核没有对应状态（左栏行由 `session_rows` 的 `SessionRow` 表达），这里明确不参与。
 */
export function createSessionEntityHandlers(options: SessionEntityOptions): SessionEntityHandlers {
	const rebindOf = (what: string): ((request: RebindRequest) => Promise<RebindResult>) => {
		const rebind = options.rebind;
		if (!rebind) throw new CoreEngineNotReadyError(what);
		return rebind;
	};
	const progress = options.progress;

	/** 已经开着的对话直接用（老口径：同一份转录不重复建，避免两个写者）。 */
	const reuse = (conversation: Conversation, target: string): void => {
		// 老口径：切到已经开着的对话也要先腾位（`switchConversation` → `displaceActive`），
		// 否则正在跑的那条既未被保留也未被退役——它这一轮跑完就再也不会出现在运行列表里。
		const active = options.registry.activeConv();
		if (active && active.id !== conversation.id) options.displace?.(active);
		options.registry.activate(conversation.id);
		options.markPrompted?.(conversation.id);
		options.noteSessionFile?.(target, conversation.meta.cwd);
		options.frames.flush(true);
		void options.frames.pushSessions?.();
		options.frames.pushConversations?.();
		progress?.("session", target, "done", "会话加载完成", "Session loaded");
	};

	/**
	 * 同一份转录的打开请求只允许一个在飞（#1040）：这里只合并**同一 runtime** 的候选对话，
	 * 避免「查空 → 重绑」窗口里各自造一条。跨 client runtime 的所有权闸在 `TranscriptClaims`
	 * （`SessionRegistry.ensure`）；两者职责不同，不要在这里再加跨客户端判据。
	 * 第二个请求等第一个落定，然后按结果复用，而不是再建一条。
	 */
	const opening = new Map<string, Promise<void>>();
	const openOnce = (target: string, run: () => Promise<void>): Promise<void> => {
		const pending = opening.get(target);
		if (pending) {
			// 等第一个打开完 → 它已经把对话建好/激活了，这里只补一次复用（失败时 bySessionFile 查不到，自然不动作）。
			return pending.then(() => {
				const opened = options.registry.bySessionFile(target);
				if (opened) reuse(opened, target);
			});
		}
		const flight = run().finally(() => {
			if (opening.get(target) === flight) opening.delete(target);
		});
		opening.set(target, flight);
		return flight;
	};

	/** 真正去打开（检查路径 → 复用已开的 → 重绑）：过户之后也走这里。 */
	const openTarget = (target: string, rebind: (request: RebindRequest) => Promise<RebindResult>): Promise<void> => {
		const isAllowedPath = options.isAllowedPath;
		if (isAllowedPath && !isAllowedPath(target)) {
			options.notice(
				"error",
				"只能打开会话目录中的对话记录",
				"Only transcripts inside the session directory can be opened",
			);
			progress?.(
				"session",
				target,
				"error",
				"只能打开会话目录中的对话记录",
				"Only transcripts inside the session directory can be opened",
			);
			options.frames.flush(false);
			return Promise.resolve();
		}
		const holder = options.registry.bySessionFile(target);
		if (holder) {
			reuse(holder, target);
			return Promise.resolve();
		}
		return openOnce(target, () => {
			const fallback = options.cwd();
			return ownerCwdOf(target, fallback).then(async (cwd) => {
				try {
					const result = await rebind({ cwd, sessionFile: target });
					// 老 `switchSession` 同一处的 `conv.promptedSinceActive = true`：从历史里明确打开过 = 用户用过它，
					// 换对话时要保留（否则切回来只能从盘上重开，已展开的历史窗口丢了）。
					options.markPrompted?.(result.conversation.id);
					// 根按**这份转录自己的 cwd**记（`ownerCwdOf` 刚从转录头解析出来的那个），
					// 不是 `options.cwd()`（当前打开的项目）。两者的区别就是「串目录」的根因。
					options.noteSessionFile?.(target, cwd);
					// 重绑末尾那一帧是「已列出」之前的，再推一次运行列表，客户端手上的那一行才不会凭空消失。
					options.frames.pushConversations?.();
					progress?.("session", target, "done", "会话加载完成", "Session loaded");
				} catch (error) {
					const message = (error as Error).message;
					const held = (error as { code?: string }).code === "session_held";
					const text = held ? "这份转录正在另一处使用，请先在那边关闭或从原页面继续" : `会话加载失败：${message}`;
					const textEn = held
						? "This transcript is in use elsewhere. Close it there or continue in the original page."
						: `Failed to load session: ${message}`;
					progress?.("session", target, "error", text, textEn);
					options.notice("error", text, textEn);
				}
			});
		});
	};
	return {
		// 先腾位再换指针（`reuse` 与两个换对话入口共用这一份，不另写判据）。
		displace: (conversation: Conversation) => options.displace?.(conversation),
		// 不用 `async` 包：端口缺失的抛错必须是**同步**的（wire 层这里是 `void` 调用，不能变成 unhandled）。
		switchSession(path: string, sessionId?: string, _independent?: boolean): Promise<void> {
			const rebind = rebindOf("switchSession");
			const wanted = (sessionId ?? "").trim();
			const trimmed = (path ?? "").trim();
			if (!trimmed) {
				// 只给 id：本进程里开着的会话可以直接切过去，没开着的需要路径（按 id 找盘上的转录是宿主知识）。
				const opened = wanted
					? options.registry.list().find((conv) => options.openSessionIdOf?.(conv.id) === wanted)
					: undefined;
				if (opened) {
					reuse(opened, opened.meta.sessionFile ?? wanted);
					return Promise.resolve();
				}
				options.notice(
					"warning",
					wanted ? `未找到会话：${wanted}` : "缺少会话路径",
					wanted ? `Session not found: ${wanted}` : "Session path is missing",
				);
				progress?.(
					"session",
					wanted,
					"error",
					wanted ? `未找到会话：${wanted}` : "缺少会话路径",
					wanted ? `Session not found: ${wanted}` : "Session path is missing",
				);
				options.frames.flush(false);
				return Promise.resolve();
			}

			const target = resolve(trimmed);
			// 本页已经持有这份转录：直接复用，先别去别人那里过户（那会撞 target.registry.add 的 already held）。
			const local = options.registry.bySessionFile(target);
			if (local) {
				reuse(local, target);
				return Promise.resolve();
			}
			const owner = options.findSessionOwner?.(target);
			if (owner && options.attachSharedConversation) {
				// 对话在另一处开着（无论是否在运行）：附着过去共享查看/继续聊——不迁移所有权、不新开写者。
				// 不用 `async` 包：端口缺失的抛错必须是同步的（见函数头注释）。
				const attach = options.attachSharedConversation;
				return attach({
					clientId: owner.clientId,
					conversationId: owner.conversationId,
					title: owner.title,
					isStreaming: owner.isStreaming,
				}).then(
					(attached) => {
						if (attached) {
							options.frames.pushConversations?.();
							progress?.(
								"session",
								target,
								"done",
								"已打开共享会话（可直接继续聊）",
								"Shared conversation opened (you can keep chatting here)",
							);
							return;
						}
						const text = `打开共享会话失败：这条对话仍在另一处（「${owner.title}」），请刷新后重试`;
						const textEn = `Failed to open the shared conversation: it is still held elsewhere ("${owner.title}"). Refresh and retry.`;
						progress?.("session", target, "error", text, textEn);
						options.notice("error", text, textEn);
					},
					(error) => {
						const message = error instanceof Error ? error.message : String(error);
						progress?.(
							"session",
							target,
							"error",
							`共享会话加载失败：${message}`,
							`Failed to open shared conversation: ${message}`,
						);
						options.notice("error", `打开共享会话失败：${message}`, `Failed to open shared conversation: ${message}`);
					},
				);
			}
			if (owner?.isStreaming) {
				options.notice(
					"warning",
					`该对话正在另一处运行中（「${owner.title}」），当前引擎不支持共享查看，无法在此打开。`,
					`This conversation is running in another window ("${owner.title}"), and this engine cannot open a shared view.`,
				);
				progress?.(
					"session",
					target,
					"error",
					`该对话正在另一处运行中（「${owner.title}」）`,
					`This conversation is running in another window ("${owner.title}")`,
				);
				options.frames.flush(false);
				return Promise.resolve();
			}
			if (owner) {
				options.notice(
					"info",
					`该对话在另一处也开着（「${owner.title}」），当前引擎不支持共享查看，已尝试在本页同时打开。`,
					`This conversation is also open in another window ("${owner.title}"). This engine cannot open a shared view, so it was opened here as well.`,
				);
			}
			return openTarget(target, rebind);
		},
	};
}

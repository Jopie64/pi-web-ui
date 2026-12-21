/**
 * SCM 提交信息生成：取该客户端的提示词设置，用独立驱动实例做一次推理，
 * 结果以 `scm_data` 回执发给请求方。
 *
 * 从 universal-session.ts 的巨型类里抽出（同一个文件目录下的协作对象）。
 */
import type { ServerLang } from "../i18n.js";
import type { ServerMessage } from "../../shared/protocol.js";
import type { ClientSettings } from "../core/runtime/settings-schema.js";
import { generateScmCommitMessageWithInference } from "../scm-commitmsg.js";
import type { AgentEventSink, BaseAgentDriver } from "./driver-base.js";

export interface ScmCommitMessageHost {
	cwd: () => string;
	clientId: () => string;
	lang: () => ServerLang;
	settings: () => ClientSettings | undefined;
	driver: () => BaseAgentDriver;
	driverFactory?: (cwd: string) => BaseAgentDriver;
	currentModel: () => string;
	send: (msg: ServerMessage) => void;
}

export async function generateScmCommitMessage(host: ScmCommitMessageHost, reqId: number): Promise<void> {
	const reply = (ok: boolean, extra: { text?: string; error?: string }) => {
		host.send({ type: "scm_data", reqId, kind: "commitmsg", ok, ...extra });
	};
	try {
		const settings = host.settings();
		const result = await generateScmCommitMessageWithInference({
			cwd: host.cwd(),
			lang: host.lang(),
			promptMode: settings?.scmCommitMsgPromptMode === "replace" ? "replace" : "append",
			customPrompt: settings?.scmCommitMsgPrompt ?? "",
			infer: async (input, systemPrompt, signal) => {
				// 独立驱动实例：不借用当前对话会话，也不把「生成提交信息」塞进用户转录。
				const driver = host.driverFactory?.(host.cwd()) ?? host.driver();
				const ownsDriver = driver !== host.driver();
				let text = "";
				let finish!: () => void;
				let fail!: (error: unknown) => void;
				const completed = new Promise<void>((resolve, reject) => {
					finish = resolve;
					fail = reject;
				});
				const sink: AgentEventSink = {
					onThinkingDelta: () => {},
					onTextDelta: (delta) => {
						text += delta;
					},
					onToolStart: () => {},
					onToolEnd: () => {},
					onTurnComplete: () => finish(),
					onError: (error) => fail(error),
				};
				const onAbort = () => {
					void driver.abort().catch(() => {});
				};
				signal?.addEventListener("abort", onAbort, { once: true });
				try {
					if (signal?.aborted) onAbort();
					await driver.createSession();
					const model = host.currentModel();
					if (model && model !== "default") await driver.setModel?.(model);
					const request = systemPrompt ? `${systemPrompt}\n\n${input}` : input;
					await Promise.all([driver.sendPrompt(request, undefined, sink), completed]);
					return text;
				} finally {
					signal?.removeEventListener("abort", onAbort);
					if (ownsDriver) driver.dispose();
				}
			},
		});
		if (result.ok) reply(true, { text: result.text });
		else reply(false, { error: result.error });
	} catch (error: unknown) {
		reply(false, { error: error instanceof Error ? error.message : String(error) });
	}
}

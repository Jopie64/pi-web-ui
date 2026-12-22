import { useEffect, useRef } from "react";
import type { AppSendContext } from "../app-globals";
import { appUrl } from "../base-url";
import { useT } from "../i18n";
import { currentPresence, notify, shouldSuppressNotify } from "../notify";
import { playSound, saveSoundSettings, type SoundSettings } from "../sounds";
import { diffStreamingCues } from "../streaming-cues";
import {
	assistantPlainText,
	saveTtsSettings,
	speak,
	startStreamSpeech,
	StreamSentenceExtractor,
	type StreamSpeechQueue,
	type TtsSettings,
} from "../tts";
import type { ClientMessage, UiTextBlock } from "../types";
import { clearConversationUnread, markConversationsUnread } from "../unread-conversations";
import { rowId, rowIsSubagent } from "../features/sidebar/session-row-view";
import { allSessionRows, findSessionRow } from "../features/sidebar/session-rows-split";
import type { ChatState, Notice } from "../use-chat";

/** 管理流式完成/提问/审批/错误的声音与桌面通知、TTS 朗读流以及 live_preview 自动打开。 */
export function useAppNotificationsAndTts({
	chat,
	activeSessionId,
	sound,
	tts,
	send,
	pushNotice,
}: {
	chat: ChatState;
	activeSessionId: string;
	sound: SoundSettings;
	tts: TtsSettings;
	send: (msg: ClientMessage, context?: AppSendContext) => boolean;
	pushNotice: (level: Notice["level"], text: string) => void;
}) {
	const t = useT();
	const prevStreamingMapRef = useRef<Map<string, boolean> | null>(null);
	const prevActiveIdRef = useRef<string | null>(null);
	const latestMessagesRef = useRef(chat.state?.messages);
	latestMessagesRef.current = chat.state?.messages;
	const notifiedDialogIds = useRef<Set<number>>(new Set());
	const notifiedQuestionIds = useRef<Set<string>>(new Set());
	const notifiedApprovalIds = useRef<Set<string>>(new Set());
	const lastErrorNotice = useRef(0);
	const prevTerminalsRef = useRef(chat.terminals);

	useEffect(() => {
		saveSoundSettings(sound);
	}, [sound]);

	useEffect(() => {
		saveTtsSettings(tts);
	}, [tts]);

	useEffect(() => {
		const prev = prevTerminalsRef.current;
		prevTerminalsRef.current = chat.terminals;
		for (const tm of chat.terminals) {
			const cmd = tm.command?.command ?? "";
			const before = prev.find((p) => p.id === tm.id);
			if (!before?.running || tm.running) continue;
			if (cmd.startsWith("pi remove ")) {
				send({ type: "extensions_reload" });
			} else if (cmd.startsWith("pi-web-ui install ") || cmd.startsWith("pi-web-ui uninstall ")) {
				send({ type: "plugins_reload" });
			} else if (cmd.startsWith("npm i -g ")) {
				send({ type: "extensions_reload" });
				send({ type: "plugins_reload" });
				send({ type: "check_updates_all", force: true });
				send({ type: "check_engines", force: true });
			}
		}
	}, [chat.terminals, send]);

	useEffect(() => {
		const activeId = chat.state?.conversationId ?? null;
		// 切会话瞬间 `chat.state` 可能是缓存里的旧快照：那一拍不当运行态证据，交给会话摘要代言。
		const stateConfirmed = !chat.stateFromCache;
		// 运行态边沿只认会话行（`session_rows`）：一条会话一行，带 activity（streaming/pending）与错误徽标。
		const cueConversations = allSessionRows(chat.sessionRows).map((row) => ({
			id: rowId(row),
			title: row.displayName || row.title,
			isStreaming: row.activity.streaming === true,
			completionPending: row.activity.pending === true,
			...(row.badges?.error ? { error: row.badges.error } : {}),
			isSubagent: rowIsSubagent(row),
		}));
		const cues = diffStreamingCues(
			prevStreamingMapRef.current,
			activeId,
			stateConfirmed ? (chat.state?.isStreaming ?? false) : null,
			cueConversations,
			prevActiveIdRef.current,
			stateConfirmed &&
				(!!chat.state?.completionPending ||
					!!chat.state?.queue?.steering.length ||
					!!chat.state?.queue?.followUp.length),
		);
		prevStreamingMapRef.current = cues.nextMap;
		prevActiveIdRef.current = activeId;

		for (const [id, isStreaming] of cues.nextMap.entries()) {
			if (isStreaming) {
				clearConversationUnread(id);
			}
		}

		if (cues.startCue) {
			playSound("start", sound);
			void notify(t("notifyStartTitle"), t("notifyStartBody"), "start", activeSessionId);
		}

		if (cues.finishedConvs.length > 0) {
			const isWindowFocused = typeof document !== "undefined" && document.hasFocus ? document.hasFocus() : true;
			const toMarkUnread: Array<{ id: string; sessionId?: string; sessionFile?: string }> = [];
			for (const finished of cues.finishedConvs) {
				if (!finished.isActive || !isWindowFocused) {
					const row = findSessionRow(chat.sessionRows, finished.id);
					toMarkUnread.push({
						id: finished.id,
						sessionId: row?.key.id,
						sessionFile: row?.address,
					});
				}
			}
			if (toMarkUnread.length > 0) {
				markConversationsUnread(toMarkUnread);
			}

			if (cues.finishedConvs.some((c) => !c.isSubagent && sound.done)) {
				playSound("done", sound);
			} else if (cues.finishedConvs.some((c) => c.isSubagent)) {
				playSound("subagentDone", sound);
			}

			const activeFinished = cues.finishedConvs.find((c) => c.isActive);
			if (activeFinished) {
				void notify(
					t("notifyDoneTitle"),
					t("notifyDoneBody"),
					activeFinished.isSubagent ? "subagentDone" : "done",
					activeSessionId,
				);
				if (tts.enabled) {
					if (tts.readReplies) {
						if (!tts.streamReplies) {
							const body = assistantPlainText(latestMessagesRef.current);
							if (body) speak(body, tts);
							else if (tts.announce && !shouldSuppressNotify(currentPresence())) speak(t("ttsAnnounceDone"), tts);
						}
					} else if (tts.announce && !shouldSuppressNotify(currentPresence())) {
						speak(t("ttsAnnounceDone"), tts);
					}
				}
			}
			for (const bg of cues.finishedConvs.filter((c) => !c.isActive)) {
				const body = bg.title ? `${bg.title}：${t("notifyDoneBody")}` : t("notifyDoneBody");
				const sessionId = findSessionRow(chat.sessionRows, bg.id)?.key.id;
				void notify(t("notifyDoneTitle"), body, bg.isSubagent ? "subagentDone" : "done", sessionId);
			}
			if (!activeFinished && tts.enabled && tts.announce && !shouldSuppressNotify(currentPresence())) {
				speak(t("ttsAnnounceDone"), tts);
			}
		}
	}, [
		chat.state?.conversationId,
		chat.stateFromCache,
		activeSessionId,
		chat.state?.isStreaming,
		chat.state?.completionPending,
		chat.state?.queue,
		chat.sessionRows,
		sound,
		tts,
		t,
	]);

	useEffect(() => {
		const activeId = chat.state?.conversationId ?? null;
		if (activeId) {
			clearConversationUnread(activeId);
			if (chat.state?.sessionId) clearConversationUnread(chat.state.sessionId);
			if (chat.state?.sessionFile) clearConversationUnread(chat.state.sessionFile);
		}
	}, [chat.state?.conversationId, chat.state?.sessionId, chat.state?.sessionFile]);

	useEffect(() => {
		const onFocus = () => {
			const activeId = chat.state?.conversationId;
			if (activeId) {
				clearConversationUnread(activeId);
				if (chat.state?.sessionId) clearConversationUnread(chat.state.sessionId);
				if (chat.state?.sessionFile) clearConversationUnread(chat.state.sessionFile);
			}
		};
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	}, [chat.state?.conversationId, chat.state?.sessionId, chat.state?.sessionFile]);

	const streamSpeechQueueRef = useRef<StreamSpeechQueue | null>(null);
	const streamExtractorRef = useRef<StreamSentenceExtractor | null>(null);
	const streamLastScanTimeRef = useRef(0);

	useEffect(() => {
		const isStreaming = chat.state?.isStreaming ?? false;
		const conversationId = chat.state?.conversationId;
		const canStreamTts = tts.enabled && tts.readReplies && tts.streamReplies;

		if (!canStreamTts || !isStreaming) {
			if (streamSpeechQueueRef.current) {
				const msgs = latestMessagesRef.current;
				const lastMsg = Array.isArray(msgs) && msgs.length > 0 ? msgs[msgs.length - 1] : null;
				if (lastMsg && lastMsg.role === "assistant" && streamExtractorRef.current) {
					const text = (lastMsg.content ?? [])
						.filter((b): b is UiTextBlock => b.type === "text")
						.map((b) => b.text ?? "")
						.join("\n");
					streamExtractorRef.current.flush(text);
				}
				streamSpeechQueueRef.current.finish();
				streamSpeechQueueRef.current = null;
				streamExtractorRef.current = null;
				streamLastScanTimeRef.current = 0;
			}
			return;
		}

		const msgs = chat.state?.messages;
		const lastMsg = Array.isArray(msgs) && msgs.length > 0 ? msgs[msgs.length - 1] : null;
		if (!lastMsg || lastMsg.role !== "assistant") return;

		const now = Date.now();
		if (now - streamLastScanTimeRef.current < 150) {
			return;
		}
		streamLastScanTimeRef.current = now;

		if (!streamSpeechQueueRef.current) {
			const queue = startStreamSpeech(tts, conversationId);
			streamSpeechQueueRef.current = queue;
			streamExtractorRef.current = new StreamSentenceExtractor((cleanSentence) => {
				queue.push(cleanSentence);
			});
		}

		const rawText = (lastMsg.content ?? [])
			.filter((b): b is UiTextBlock => b.type === "text")
			.map((b) => b.text ?? "")
			.join("\n");

		streamExtractorRef.current?.feed(rawText);
	}, [chat.state?.messages, chat.state?.isStreaming, chat.state?.conversationId, tts]);

	useEffect(() => {
		const id = chat.dialog?.id ?? null;
		if (id !== null && !notifiedDialogIds.current.has(id)) {
			notifiedDialogIds.current.add(id);
			if (notifiedDialogIds.current.size > 64) {
				const oldest = notifiedDialogIds.current.values().next().value;
				if (oldest !== undefined) notifiedDialogIds.current.delete(oldest);
			}
			playSound("question", sound);
			void notify(t("notifyQuestionTitle"), t("notifyQuestionBody"), "question");
			if (tts.enabled && tts.announce && !shouldSuppressNotify(currentPresence())) speak(t("ttsAnnounceQuestion"), tts);
		}
	}, [chat.dialog, sound, tts, t]);

	useEffect(() => {
		const qid = chat.question?.id ?? null;
		const rid = chat.remoteQuestion ? `${chat.remoteQuestion.owner}:${chat.remoteQuestion.id}` : null;
		const notificationSessions = new Set<string | undefined>();

		if (qid !== null && !notifiedQuestionIds.current.has(qid)) {
			notifiedQuestionIds.current.add(qid);
			notificationSessions.add(activeSessionId);
		}
		if (rid !== null && !notifiedQuestionIds.current.has(rid)) {
			notifiedQuestionIds.current.add(rid);
			notificationSessions.add(undefined);
		}

		for (const row of allSessionRows(chat.sessionRows)) {
			if (row.activity.question === undefined) continue;
			const id = rowId(row);
			const questionId = row.activity.questionId;
			const qKey = questionId ? `q:${questionId}` : `conv-q:${id}`;
			if (!notifiedQuestionIds.current.has(qKey)) {
				notifiedQuestionIds.current.add(qKey);
				if (questionId) notifiedQuestionIds.current.add(questionId);
				if (qid !== questionId) {
					notificationSessions.add(row.key.id);
				}
			}
		}

		if (notifiedQuestionIds.current.size > 64) {
			const oldest = notifiedQuestionIds.current.values().next().value;
			if (oldest !== undefined) notifiedQuestionIds.current.delete(oldest);
		}

		if (notificationSessions.size > 0) {
			playSound("question", sound);
			for (const sessionId of notificationSessions) {
				void notify(t("notifyQuestionTitle"), t("notifyQuestionBody"), "question", sessionId);
			}
			if (tts.enabled && tts.announce && !shouldSuppressNotify(currentPresence())) speak(t("ttsAnnounceQuestion"), tts);
		}
	}, [chat.question, chat.remoteQuestion, chat.sessionRows, activeSessionId, sound, tts, t]);

	useEffect(() => {
		const approval = chat.approval;
		const id = approval?.id ?? null;
		if (id !== null && !notifiedApprovalIds.current.has(id)) {
			notifiedApprovalIds.current.add(id);
			if (notifiedApprovalIds.current.size > 64) {
				const oldest = notifiedApprovalIds.current.values().next().value;
				if (oldest !== undefined) notifiedApprovalIds.current.delete(oldest);
			}
			playSound("approval", sound);
			const tool = typeof approval?.toolName === "string" ? approval.toolName : "";
			void notify(
				t("notifyApprovalTitle"),
				tool ? t("notifyApprovalBodyTool", { tool }) : t("notifyApprovalBody"),
				"approval",
			);
			if (tts.enabled && tts.announce && !shouldSuppressNotify(currentPresence())) speak(t("ttsAnnounceApproval"), tts);
		}
	}, [chat.approval, sound, tts, t]);

	useEffect(() => {
		const err = [...chat.notices].reverse().find((n) => n.level === "error");
		if (err && err.id !== lastErrorNotice.current) {
			lastErrorNotice.current = err.id;
			playSound("error", sound);
			void notify(t("notifyErrorTitle"), t("notifyErrorBody"), "error");
			if (tts.enabled && tts.announce && !shouldSuppressNotify(currentPresence())) speak(t("ttsAnnounceError"), tts);
		}
	}, [chat.notices, sound, tts, t]);

	const openedPreviewIds = useRef<Set<string>>(new Set());
	useEffect(() => {
		const msgs = chat.state?.messages ?? [];
		for (const m of msgs) {
			if (m.toolName !== "live_preview" || openedPreviewIds.current.has(m.id)) continue;
			openedPreviewIds.current.add(m.id);
			let url = "";
			for (const b of m.content ?? []) {
				if ((b as { type?: string }).type !== "text") continue;
				// 只认「本地绝对路径的 markdown 链接」，不绑死文案（插件换措辞/加图标不该让自动预览失效）。
				const hit = /\]\((\/(?!\/)[^)\s]+)\)/.exec((b as { text?: string }).text ?? "");
				if (hit?.[1]) {
					url = hit[1];
					break;
				}
			}
			if (!url) continue;
			let opened: Window | null = null;
			try {
				const finalUrl = new URL(appUrl(url), window.location.href);
				if (finalUrl.origin === window.location.origin && document.hasFocus()) {
					opened = window.open(finalUrl.href, "_blank", "noopener");
				}
			} catch {
				opened = null;
			}
			if (!opened) pushNotice("info", url);
		}
	}, [chat.state?.messages, pushNotice]);
}

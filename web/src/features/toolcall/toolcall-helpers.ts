import { useEffect } from "react";
import type { UiImageBlock, UiMessage, UiToolCallBlock } from "../../types";
import { formatDuration, resolveToolTimeRange } from "../../tool-time";
import type { useT } from "../../i18n";
import { openContextMenu } from "../../context-menu-state";
import { openToolInfo } from "../../tool-info-state";
import { getToolInspectorState, openToolInspector, updateToolInspectorLive } from "../../tool-inspector-state";
import { createHostSlotEntry, type UiSlotEntry } from "../../ui-slots";
import { parsePresentArgs, presentCardItems, previewablePresentKind, primaryPreviewItem } from "../../present-items";
import { openFilePreviewList } from "../../file-preview-bridge";
import type { ToolArgHints } from "../../tool-args";
import type { KillBashHandler, ToolStatusClass, ToolView } from "./toolcall-types";

export function extractToolResultText(
	view: ToolView,
	t: ReturnType<typeof useT>,
): { rawOutput: string; output: string } {
	const rawOutput = view.result
		? view.result.content.map((b) => (b.type === "text" ? b.text : "")).join("")
		: (view.liveOutput ?? "");
	const output = rawOutput.replace(/…\[LIVE_OMIT:(\d+)\]…\n/, (_, n) => t("liveOutputOmitted", { n }));
	return { rawOutput, output };
}

export function filterValidImageBlocks(result?: UiMessage): UiImageBlock[] {
	const content = result?.content ?? [];
	return content.filter(
		(b): b is UiImageBlock =>
			b.type === "image" &&
			typeof (b as UiImageBlock).dataUrl === "string" &&
			(((b as UiImageBlock).dataUrl as string).startsWith("data:") ||
				((b as UiImageBlock).dataUrl as string).startsWith("/")),
	);
}

export function extractToolResultImages(result?: UiMessage): string[] {
	return filterValidImageBlocks(result).map((b) => b.dataUrl as string);
}

export function hasToolResultMarkdown(content: UiMessage["content"] | undefined): boolean {
	if (!Array.isArray(content)) return false;
	for (const b of content) {
		if (b.type === "text" && typeof (b as { text?: unknown }).text === "string") {
			const str = (b as { text: string }).text;
			if (/(?:```|#\s+|\|\s*[-:]+\s*\|)/m.test(str.slice(0, 500))) return true;
		}
	}
	return false;
}

export function tryOpenPresentPreview(argumentsText: string | undefined, details: unknown): boolean {
	const args = parsePresentArgs(argumentsText);
	if (!args) return false;
	const items = presentCardItems(args, details);
	const previewList = items
		.filter((i) => previewablePresentKind(i.kind))
		.map((i) => ({ path: i.target, name: i.name }));
	if (previewList.length === 0) return false;
	const target = primaryPreviewItem(items);
	const idx = target ? previewList.findIndex((f) => f.path === target.target) : 0;
	return openFilePreviewList(previewList, idx >= 0 ? idx : 0);
}

export interface ToolStatusState {
	running: boolean;
	done: boolean;
	waitingModel: boolean;
	/** 没有结果、没有状态、消息也不再流式：这一轮被中断了（#1113）。 */
	interrupted: boolean;
	isError: boolean;
	statusClass: ToolStatusClass;
	statusLabel: string;
	duration: string;
	durationMs?: number;
	timeRange: ReturnType<typeof resolveToolTimeRange>;
	exitHint: string;
}

export function resolveToolStatusState({
	view,
	t,
	persistedDurationMs,
}: {
	view: ToolView;
	t: ReturnType<typeof useT>;
	persistedDurationMs?: number;
}): ToolStatusState {
	const running = !view.result && view.streaming && !view.status;
	const done = view.result !== undefined;
	const waitingModel = !view.result && !!view.status;
	// 历史转录里的孤儿 toolCall（回合被 stop / 驱动报错中断，从未落过结果）靠这条自愈（#1113）。
	// 判据必须用**回合级** streaming：pi 引擎会把中间那条 assistant 消息先落进 messages，
	// 多工具回合里第一个结果到达后，该消息不再是 streamingMessage，消息级标记会误判「已中断」。
	const interrupted = !view.result && !view.status && !view.streaming && !view.turnStreaming;
	const isError = view.result?.isError ?? view.status?.isError ?? false;

	const statusDuration = view.status?.durationMs;
	const resultDuration = (view.result as unknown as { durationMs?: number } | undefined)?.durationMs;
	const fallbackStatusDuration = statusDuration ?? persistedDurationMs;
	const durationMs = typeof resultDuration === "number" ? resultDuration : fallbackStatusDuration;
	const timeRange = resolveToolTimeRange(view.result?.timestamp, resultDuration, fallbackStatusDuration);

	const statusClass: ToolStatusClass = isError
		? "err"
		: done
			? "ok"
			: running || waitingModel
				? "run"
				: interrupted
					? "err"
					: "idle";
	let statusLabel = isError
		? t("error")
		: done
			? t("done")
			: running
				? t("running")
				: waitingModel
					? t("toolDoneWaitingModel")
					: interrupted
						? t("toolInterrupted")
						: t("toolQueued");
	const duration = (waitingModel || done) && durationMs !== undefined ? formatDuration(durationMs) : "";
	if ((waitingModel || done) && duration) statusLabel = `${statusLabel} · ${duration}`;

	const exitHint = waitingModel && view.status?.exitCode !== undefined ? `exit ${view.status.exitCode}` : "";

	return {
		running,
		done,
		waitingModel,
		interrupted,
		isError,
		statusClass,
		statusLabel,
		duration,
		durationMs,
		timeRange,
		exitHint,
	};
}

export function openToolCallInspector({
	block,
	view,
	isPresent,
	isBash,
	inspectorTitle,
	hints,
	status,
	onKillBash,
	t,
}: {
	block: UiToolCallBlock;
	view: ToolView;
	isPresent: boolean;
	isBash: boolean;
	inspectorTitle: string;
	hints: ToolArgHints;
	status: ToolStatusState;
	onKillBash?: KillBashHandler;
	t: ReturnType<typeof useT>;
}): void {
	const { rawOutput, output } = extractToolResultText(view, t);
	const images = extractToolResultImages(view.result);
	const currentPresentArgs = isPresent ? parsePresentArgs(block.argumentsText) : null;

	openToolInspector({
		isThinking: false,
		name: block.name,
		title: inspectorTitle,
		status: status.statusLabel,
		statusClass: status.statusClass,
		duration: status.duration,
		durationMs: status.durationMs,
		startTimestamp: status.timeRange.start,
		endTimestamp: status.timeRange.end,
		exitHint: status.exitHint,
		hints,
		args: block.argumentsText || "",
		rawOutput,
		output,
		details: view.result?.details,
		images,
		isError: status.isError,
		toolCallId: view.result?.toolCallId ?? block.id,
		resultTimestamp: view.result?.timestamp,
		onKillBash: isBash ? onKillBash : undefined,
		presentData:
			isPresent && currentPresentArgs
				? {
						title: currentPresentArgs.title,
						note: currentPresentArgs.note,
						items: currentPresentArgs.items,
					}
				: null,
	});
}

export function openToolCallContextMenu({
	event,
	block,
	isBash,
	isBashRunning,
	onKillBash,
	uiContextToolCall,
	onUiAction,
	t,
}: {
	event: React.MouseEvent<HTMLDivElement>;
	block: UiToolCallBlock;
	isBash: boolean;
	isBashRunning: boolean;
	onKillBash?: KillBashHandler;
	uiContextToolCall?: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
	t: ReturnType<typeof useT>;
}): void {
	const baseEntries = uiContextToolCall ?? [];
	const entries: UiSlotEntry[] = [];
	if (isBash && onKillBash) {
		entries.push(
			createHostSlotEntry({
				id: "host:kill-bash",
				slot: "contextmenu.toolcall",
				label: t("toolInspectorStopBash"),
				icon: "■",
				kind: "action",
				order: -1,
				when: isBashRunning ? undefined : ["disabled"],
			}),
		);
	}
	entries.push(...baseEntries);
	if (entries.length === 0) return;

	event.preventDefault();
	event.stopPropagation();
	openContextMenu({
		x: event.clientX,
		y: event.clientY,
		slot: "contextmenu.toolcall",
		target: { id: block.id, kind: "toolcall", label: block.name },
		entries,
		onHostAction: (entry) => {
			if (entry.id === "host:kill-bash") {
				onKillBash?.();
				return undefined;
			}
			if (entry.id === "host:tool-info") {
				openToolInfo(block.name);
				return undefined;
			}
			onUiAction?.(entry);
			return undefined;
		},
	});
}

export function useToolInspectorLiveSync({
	blockId,
	view,
	statusClass,
	statusLabel,
	duration,
	durationMs,
	startTimestamp,
	endTimestamp,
	exitHint,
	isError,
	isBash,
	onKillBash,
	t,
}: {
	blockId: string;
	view: ToolView;
	statusClass: ToolStatusClass;
	statusLabel: string;
	duration: string;
	durationMs?: number;
	startTimestamp?: number;
	endTimestamp?: number;
	exitHint: string;
	isError: boolean;
	isBash: boolean;
	onKillBash?: KillBashHandler;
	t: ReturnType<typeof useT>;
}) {
	useEffect(() => {
		const cur = getToolInspectorState();
		const myToolCallId = view.result?.toolCallId ?? blockId;
		if (!cur || cur.isThinking || (cur.toolCallId !== blockId && cur.toolCallId !== myToolCallId)) {
			return;
		}

		const { rawOutput: currentRaw, output: currentOutput } = extractToolResultText(view, t);
		const currentImages = extractToolResultImages(view.result);

		updateToolInspectorLive(cur.toolCallId!, {
			status: statusLabel,
			statusClass,
			duration,
			durationMs,
			startTimestamp,
			endTimestamp,
			exitHint,
			rawOutput: currentRaw,
			output: currentOutput,
			details: view.result?.details,
			images: currentImages,
			isError,
			resultTimestamp: view.result?.timestamp,
			onKillBash: isBash ? onKillBash : undefined,
		});
	}, [
		blockId,
		view.liveOutput,
		view.result,
		view.status,
		statusClass,
		statusLabel,
		duration,
		durationMs,
		startTimestamp,
		endTimestamp,
		exitHint,
		isError,
		isBash,
		onKillBash,
		t,
	]);
}

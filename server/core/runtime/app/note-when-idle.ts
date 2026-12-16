import type { NoteDeliveryReceipt } from "./note-delivery.js";

interface ConversationLike {
	id: string;
	phase: string;
}

interface NoteWhenIdleRuntime {
	disposed: boolean;
	registry: { get(conversationId: string): ConversationLike | undefined };
	turns: { whenIdle(conversationId: string): Promise<void> };
	deliverNote(conversationId: string, text: string): Promise<NoteDeliveryReceipt>;
}

/**
 * 定时任务唤醒：目标对话正在跑时等它空闲后再投递，用户消息优先，不插队打断当前回合。
 * 期间用户新起的回合也继续等；目标已退役则如实回 missed。
 */
export async function deliverNoteWhenIdle(
	runtime: unknown,
	conversationId: string,
	text: string,
): Promise<NoteDeliveryReceipt> {
	const host = runtime as NoteWhenIdleRuntime;
	const conv = host.registry.get(conversationId);
	if (host.disposed || !conv) return host.deliverNote(conversationId, text);
	while (!host.disposed && conv.phase === "running") {
		await host.turns.whenIdle(conv.id);
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
	}
	if (conv.phase !== "idle" && conv.phase !== "running") {
		return { ok: false, state: "missed", error: `core: note rejected: ${conversationId} is ${conv.phase}` };
	}
	return host.deliverNote(conversationId, text);
}

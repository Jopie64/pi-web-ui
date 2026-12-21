/**
 * 通用引擎会话的计划清单操作：增删改步骤 / Markdown，并决定给 UI 发哪一版计划。
 *
 * 为什么单列一个邻居文件：这些规则只围绕 `PlanStore` 与当前对话打转；
 * 计划存储与出帧仍归 `UniversalSession`（端口 `PlanOpsHost`）。
 */
import type { PlanState, PlanStep } from "../../shared/protocol.js";
import type { PlanStore } from "../core/runtime/domains/goals/plan-store.js";

export interface PlanOpsHost {
	activeConversationId(): string | undefined;
	planStore(): PlanStore;
	emitPlanUpdate(conversationId: string, plan: PlanState | null): void;
}

export function hasPlanContent(plan: PlanState): boolean {
	return plan.steps.length > 0 || Boolean(plan.markdown);
}

export function updateUniversalPlan(
	host: PlanOpsHost,
	steps: PlanStep[],
	activeStepId?: string | null,
	conversationId?: string,
): void {
	const targetId = conversationId || host.activeConversationId();
	if (!targetId) return;
	const plan = host.planStore().setPlan(targetId, steps, activeStepId, targetId);
	host.emitPlanUpdate(targetId, hasPlanContent(plan) ? plan : null);
}

export function updateUniversalPlanMarkdown(host: PlanOpsHost, markdown: string | null, conversationId?: string): void {
	const targetId = conversationId || host.activeConversationId();
	if (!targetId) return;
	const plan = host.planStore().setMarkdown(targetId, markdown, targetId);
	host.emitPlanUpdate(targetId, hasPlanContent(plan) ? plan : null);
}

export function updateUniversalPlanStep(
	host: PlanOpsHost,
	stepId: string,
	patch: Partial<PlanStep>,
	conversationId?: string,
): void {
	const targetId = conversationId || host.activeConversationId();
	if (!targetId) return;
	const plan = host.planStore().updateStep(targetId, stepId, patch, targetId);
	if (plan) host.emitPlanUpdate(targetId, plan);
}

export function deleteUniversalPlanStep(host: PlanOpsHost, stepId: string, conversationId?: string): void {
	const targetId = conversationId || host.activeConversationId();
	if (!targetId) return;
	const plan = host.planStore().deleteStep(targetId, stepId, targetId);
	if (plan) host.emitPlanUpdate(targetId, hasPlanContent(plan) ? plan : null);
}

export function addUniversalPlanStep(
	host: PlanOpsHost,
	step: PlanStep,
	afterStepId?: string,
	conversationId?: string,
): void {
	const targetId = conversationId || host.activeConversationId();
	if (!targetId) return;
	const plan = host.planStore().addStep(targetId, step, afterStepId, targetId);
	if (plan) host.emitPlanUpdate(targetId, plan);
}

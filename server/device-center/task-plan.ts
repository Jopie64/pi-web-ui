import type { DeviceTaskPlanReadyFrame, PlanStep } from "../../shared/protocol.js";

export function validateTaskPlan(value: unknown): DeviceTaskPlanReadyFrame["plan"] | undefined {
	if (!value || typeof value !== "object") return;
	const plan = value as Record<string, unknown>;
	if (plan.state !== "ready" || !Array.isArray(plan.steps) || plan.steps.length < 1 || plan.steps.length > 32) return;
	if (plan.summary !== undefined && (typeof plan.summary !== "string" || plan.summary.length > 500)) return;
	const ids = new Set<string>();
	const steps: PlanStep[] = [];
	for (const raw of plan.steps) {
		if (!raw || typeof raw !== "object") return;
		const step = raw as Record<string, unknown>;
		if (typeof step.id !== "string" || !step.id.trim() || step.id.length > 64 || ids.has(step.id.trim())) return;
		if (typeof step.content !== "string" || !step.content.trim() || step.content.length > 1000) return;
		if (!["pending", "in_progress", "done", "failed"].includes(step.status as string)) return;
		ids.add(step.id.trim());
		steps.push({
			id: step.id.trim(),
			content: step.content.trim(),
			status: step.status as PlanStep["status"],
		});
	}
	return { state: "ready", steps, ...(plan.summary === undefined ? {} : { summary: plan.summary as string }) };
}

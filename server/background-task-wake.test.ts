import { describe, expect, it } from "vitest";
import { shouldWakeForJobExit } from "./background-task-service.js";
import type { BgTaskSnapshot } from "./bg-tasks/index.js";

function job(status: BgTaskSnapshot["status"], reason?: string): BgTaskSnapshot {
	return {
		id: "j1",
		name: "test",
		command: "true",
		status,
		reason,
		startTime: 1,
		outputPath: "out",
		metadataPath: "meta",
	} as BgTaskSnapshot;
}

describe("shouldWakeForJobExit", () => {
	it("never: 从不唤醒", () => {
		expect(shouldWakeForJobExit("never", job("completed"))).toBe(false);
		expect(shouldWakeForJobExit("never", job("failed"))).toBe(false);
	});
	it("batch: 任何终态都唤醒（不再被其它在跑任务拦下）", () => {
		expect(shouldWakeForJobExit("batch", job("completed"))).toBe(true);
		expect(shouldWakeForJobExit("batch", job("failed"))).toBe(true);
	});
	it("failures/缺省: 仅失败或超时唤醒", () => {
		expect(shouldWakeForJobExit(undefined, job("completed"))).toBe(false);
		expect(shouldWakeForJobExit("failures", job("completed"))).toBe(false);
		expect(shouldWakeForJobExit("failures", job("failed"))).toBe(true);
	});
});

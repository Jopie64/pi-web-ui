/**
 * 设备任务状态词表单源守卫（docs/archive/single-source-remediation.md 批次 C）。
 *
 * relay 校验帧、hub 接收帧、store 判终态原本各抄一份状态数组：加一个终态时漏抄一处，
 * 设备的最终结果帧会被当成「Unknown task」丢掉，任务在 hub 侧永不收尾。
 * 词表与判定只许住在 `server/device-center/task-status.ts`。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	isReportableTaskStatus,
	isTaskStatus,
	isTerminalStatus,
	TASK_STATUSES,
} from "../../server/device-center/task-status.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SINGLE_SOURCE = "server/device-center/task-status.ts";

/** 必须走判定的三个消费者。 */
const CONSUMERS = ["server/device-center/relay.ts", "server/device-center/hub.ts", "server/device-center/store.ts"];

function source(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

describe("设备任务状态：单源", () => {
	it("词表本身只有一份（其它文件不许再列同一串状态）", () => {
		const literal = /\["running",\s*"completed",\s*"failed",\s*"interrupted"\]/;
		expect(source(SINGLE_SOURCE)).toMatch(literal);
		const offenders = CONSUMERS.filter((rel) => literal.test(source(rel)));
		expect(offenders, "改调 isReportableTaskStatus / isTerminalStatus").toEqual([]);
	});

	it("判定语义：可上报子集没有排队态，终态就是三种", () => {
		expect(TASK_STATUSES).toEqual(["queued", "waiting", "running", "completed", "failed", "interrupted"]);
		expect(isReportableTaskStatus("queued")).toBe(false);
		expect(isReportableTaskStatus("waiting")).toBe(false);
		expect(isReportableTaskStatus("running")).toBe(true);
		expect(isReportableTaskStatus("interrupted")).toBe(true);
		expect(isReportableTaskStatus("bogus")).toBe(false);
		expect(isReportableTaskStatus(undefined)).toBe(false);
		expect(isTaskStatus("queued")).toBe(true);
		expect(isTerminalStatus("completed")).toBe(true);
		expect(isTerminalStatus("running")).toBe(false);
	});

	it("store 的 isTerminal 就是单源判定（不许另写一份）", () => {
		expect(source("server/device-center/store.ts")).toContain("isTerminalStatus");
		expect(source("server/device-center/relay.ts")).toContain("isTerminalStatus");
		expect(source("server/device-center/hub.ts")).toContain("isReportableTaskStatus");
	});
});

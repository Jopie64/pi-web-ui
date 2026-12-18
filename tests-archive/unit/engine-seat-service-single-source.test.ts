/**
 * 引擎席位服务单源守卫（docs/archive/single-source-remediation.md §五 第 2 项）。
 *
 * `UniversalAgentService` 与 `DurableAgentService` 曾经各写一份 260 行席位脚手架，且已经分叉：
 * - `detach(clientId, send?)`：universal 无 `send` 时 dispose+摘除，durable 永不清理（幽灵席位）；
 * - `applyPluginMarkers()`：durable 空实现，插件标记变更后不重推设置；
 * - `activeConversations()`：universal 数「有活回合的对话」，durable 数「在跑的席位」。
 *
 * 现在脚手架只在 `server/universal/engine-seat-service.ts`，两个引擎各自只声明
 * 引擎 id + 造驱动的方式（+ 默认能力集）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_DURABLE_CAPABILITIES, DEFAULT_UNIVERSAL_CAPABILITIES } from "../../server/engine-capabilities.js";
import { DurableAgentService } from "../../server/durable/durable-agent-service.js";
import { EngineSeatService } from "../../server/universal/engine-seat-service.js";
import { MockAgentDriver } from "../../server/universal/drivers/mock-driver.js";
import { UniversalAgentService } from "../../server/universal/universal-service.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SEAT_SOURCE = "server/universal/engine-seat-service.ts";
const ENGINES = ["server/universal/universal-service.ts", "server/durable/durable-agent-service.ts"];
/** 只许住在单源里的席位机件（子类再写一遍 = 又长出第二份）。 */
const SCAFFOLD = [
	"async attach(",
	"detach(",
	"serviceStatus(",
	"activeConversations(",
	"applyPluginMarkers(",
	"applyPluginAgentTools(",
	"takeOverConversation(",
	"listExternalRunning(",
	"quiesce(",
	"readConversationForPlugins(",
];

function source(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

class TestSeatService extends EngineSeatService {
	constructor(dataDir: string) {
		super({
			cwd: dataDir,
			dataDir,
			engine: "claude",
			createDriver: (cwd: string) => new MockAgentDriver(cwd),
			capabilities: DEFAULT_UNIVERSAL_CAPABILITIES,
		});
	}
}

describe("引擎席位服务：单源", () => {
	it("两个引擎都继承同一份脚手架，且不再自己写席位方法", () => {
		for (const rel of ENGINES) {
			expect(source(rel), `${rel} 没有继承 EngineSeatService`).toContain("extends EngineSeatService");
			const own = SCAFFOLD.filter((name) => source(rel).includes(name));
			expect(own, `${rel} 又实现了一遍席位机件`).toEqual([]);
		}
		expect(source(SEAT_SOURCE)).toContain("export abstract class EngineSeatService");
	});

	it("detach 不带 send = 整个席位下线（两个引擎同一语义，不留幽灵会话）", async () => {
		const service = new TestSeatService("/tmp/seat-single-source");
		try {
			const sink = (): void => {};
			await service.attach("c1", sink);
			expect(service.get("c1")).toBeDefined();
			service.detach("c1");
			expect(service.get("c1")).toBeUndefined();
			// 再挂回来必须是全新席位（旧席位的会话/驱动已释放）。
			await service.attach("c1", sink);
			expect(service.get("c1")).toBeDefined();
		} finally {
			await service.disposeAll();
		}
	});

	it("没有席位时也能回答能力集（durable 不再缺这块）", () => {
		const universal = new UniversalAgentService({ cwd: "/tmp/x", dataDir: "/tmp/x-seat" });
		const durable = new DurableAgentService({ cwd: "/tmp/x", dataDir: "/tmp/x-seat" });
		expect(universal.getCapabilities()).toEqual(DEFAULT_UNIVERSAL_CAPABILITIES);
		expect(durable.getCapabilities()).toEqual(DEFAULT_DURABLE_CAPABILITIES);
	});

	it("统计口径只有一个：有活回合的对话数（不是在跑的席位数）", () => {
		expect(source(SEAT_SOURCE)).toContain("session.activeConversations()");
		expect(source("server/durable/durable-agent-service.ts")).not.toContain("isStreaming");
	});
});

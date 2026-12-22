import { describe, expect, it } from "vitest";
import { replayToolGate } from "./gate-replay.js";
import { DEFAULT_CLIENT_SETTINGS } from "../../settings-schema.js";

function makeSession(names: string[]) {
	let active = [...names];
	const defs = new Map(
		names.map((name) => [name, { name, description: name, parameters: { type: "object", properties: {} } }]),
	);
	return {
		getActiveToolNames: () => [...active],
		setActiveToolsByName: (next: string[]) => {
			active = [...next];
		},
		getAllTools: () => [...defs.values()],
		getToolDefinition: (name: string) => defs.get(name),
	};
}

describe("replayToolGate 的会话级工具白名单", () => {
	it("白名单是最终口径：只留列内已注册工具；空数组 = 全关；未给白名单时按常规门控", () => {
		const settings = {
			...DEFAULT_CLIENT_SETTINGS,
			disabledAgentTools: [],
			toolLazyLoading: false,
			toolOnDemandTools: [],
		};
		const session = makeSession(["read", "bash", "edit"]);

		const onlyRead = replayToolGate({ session, settings, allowedTools: ["read", "not-registered"] });
		expect(onlyRead.active).toEqual(["read"]);

		const none = replayToolGate({ session, settings, allowedTools: [] });
		expect(none.active).toEqual([]);

		// 常规门控：默认允许全部三个（未禁用、非按需）
		const normal = replayToolGate({ session, settings });
		expect(normal.active).toEqual(expect.arrayContaining(["read", "bash", "edit"]));
	});
});

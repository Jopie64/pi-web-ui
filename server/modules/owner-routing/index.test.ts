import { describe, expect, it, vi } from "vitest";
import { ENGINE_CATALOG } from "../../../shared/engine-catalog.js";
import type { EngineHolder } from "../../engine-owner-route.js";
import { createOwnerRouting } from "./index.js";

function holder(engine: string, clients: string[]) {
	const notices: Array<{ level: string; text: string; textEn: string }> = [];
	const service = {
		get: (id: string) =>
			clients.includes(id)
				? {
						emitNotice: (level: string, text: string, textEn: string) => notices.push({ level, text, textEn }),
					}
				: undefined,
	};
	return { notices, holder: { engine, service } as unknown as EngineHolder };
}

describe("owner-routing", () => {
	it("engineLabel：认识的引擎取目录名，不认识的退回大写短名", () => {
		const { engineLabel } = createOwnerRouting({ holders: () => [] });
		expect(engineLabel("dsh")).toBe(ENGINE_CATALOG.dsh?.name ?? "DSH");
		expect(engineLabel("zzz-unknown" as never)).toBe("ZZZ-UNKNOWN");
	});

	it("noticeToClient：只发给真正持有该连接的引擎，未知连接不抛", () => {
		const a = holder("pi", []);
		const b = holder("dsh", ["c1"]);
		const { noticeToClient } = createOwnerRouting({ holders: () => [a.holder, b.holder] });

		noticeToClient("c1", "info", "你好", "hi");
		noticeToClient("nobody", "info", "你好", "hi");

		expect(a.notices).toEqual([]);
		expect(b.notices).toEqual([{ level: "info", text: "你好", textEn: "hi" }]);
	});

	it("refuseOwnerRoute：三种失败口径都如实回执", () => {
		const h = holder("dsh", ["c1"]);
		const { refuseOwnerRoute } = createOwnerRouting({ holders: () => [h.holder] });
		const name = ENGINE_CATALOG.dsh?.name ?? "DSH";

		refuseOwnerRoute("c1", { kind: "no-owner" } as never, "接管", "take over");
		refuseOwnerRoute("c1", { kind: "unsupported", holder: h.holder } as never, "接管", "take over");
		refuseOwnerRoute("c1", { kind: "target-detached", holder: h.holder } as never, "接管", "take over");

		expect(h.notices).toHaveLength(3);
		expect(h.notices[0].text).toContain("已经没有这条对话");
		expect(h.notices[1].text).toContain(name);
		expect(h.notices[1].text).toContain("接管");
		expect(h.notices[2].text).toContain("没有挂载");
		for (const n of h.notices) expect(n.level).toBe("warning");
	});
});

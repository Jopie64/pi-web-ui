/**
 * 每轮事实记账（`TurnContextLedger`）单源：内核与通用引擎共用这一份判定，行为以这里为准。
 */
import { describe, expect, it } from "vitest";
import { TurnContextLedger } from "./turn-context.js";

describe("TurnContextLedger", () => {
	it("同一份事实只说一次；承认（commit）之后再来同一份就不必说", () => {
		const ledger = new TurnContextLedger();
		const note = ledger.noteFor("conv", "认领：a.ts");
		expect(note?.text).toBe("认领：a.ts");
		// 只是「判了」还没「记账」：再判一次仍然要投（先投递、后记账）。
		expect(ledger.noteFor("conv", "认领：a.ts")?.key).toBe(note?.key);
		ledger.commit("conv", note);
		expect(ledger.noteFor("conv", "认领：a.ts")).toBeUndefined();
	});

	it("事实变了就再说一遍", () => {
		const ledger = new TurnContextLedger();
		ledger.commit("conv", ledger.noteFor("conv", "认领：a.ts"));
		expect(ledger.noteFor("conv", "认领：a.ts、b.ts")?.text).toBe("认领：a.ts、b.ts");
	});

	it("这一轮没有事实 = 忘掉旧指纹，同样文案再出现算新的事实", () => {
		const ledger = new TurnContextLedger();
		ledger.commit("conv", ledger.noteFor("conv", "认领：a.ts"));
		expect(ledger.noteFor("conv", "  ")).toBeUndefined();
		expect(ledger.noteFor("conv", "认领：a.ts")?.text).toBe("认领：a.ts");
	});

	it("按会话分桶：另一个会话的事实互不影响", () => {
		const ledger = new TurnContextLedger();
		ledger.commit("a", ledger.noteFor("a", "认领：x.ts"));
		expect(ledger.noteFor("b", "认领：x.ts")?.text).toBe("认领：x.ts");
	});
});

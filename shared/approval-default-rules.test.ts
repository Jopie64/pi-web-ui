import { describe, expect, it } from "vitest";
import { DEFAULT_APPROVAL_RULES } from "./approval-default-rules.js";

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

describe("审批规则文案双语（rm -rf 等高危检测）", () => {
	it("每条内置规则都带 labelEn/reasonEn，且不含中文", () => {
		for (const r of DEFAULT_APPROVAL_RULES) {
			expect(r.labelEn, `${r.id} 缺 labelEn`).toBeTruthy();
			expect(r.reasonEn, `${r.id} 缺 reasonEn`).toBeTruthy();
			expect(r.labelEn).not.toMatch(CJK);
			expect(r.reasonEn).not.toMatch(CJK);
		}
	});

	it("rm -rf 规则的英文文案确实存在（弹窗按语言取 reasonEn）", () => {
		const rule = DEFAULT_APPROVAL_RULES.find((r) => r.id === "builtin.bash.rm-rf");
		expect(rule?.reasonEn).toContain("rm -rf");
		expect(rule?.labelEn).toContain("rm -rf");
	});
});

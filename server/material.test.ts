import { describe, expect, it } from "vitest";
import { type MaterialRef, describeMaterials } from "./material.js";

const one: MaterialRef[] = [{ kind: "file", ref: "src/a.ts", abs: "C:/w/src/a.ts" }];

describe("material · 材料清单一句话跟界面语言走", () => {
	it("默认中文", () => {
		expect(describeMaterials(one)).toBe("材料：src/a.ts");
	});

	it("lang=en 用英文标签与分隔符", () => {
		expect(describeMaterials(one, "en")).toBe("Materials: src/a.ts");
	});

	it("超过 3 个材料时标题也双语", () => {
		const many: MaterialRef[] = [1, 2, 3, 4].map((n) => ({ kind: "file", ref: `f${n}.ts`, abs: `C:/w/f${n}.ts` }));
		expect(describeMaterials(many, "en")).toContain("[Materials — read them before acting; do not edit from memory]");
		expect(describeMaterials(many, "zh")).toContain("【材料（动手前先读，不要凭印象改）】");
	});

	it("空清单两种语言都返回空串", () => {
		expect(describeMaterials([], "en")).toBe("");
		expect(describeMaterials([], "zh")).toBe("");
	});
});

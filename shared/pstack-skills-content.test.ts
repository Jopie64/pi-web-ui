import { describe, expect, it } from "vitest";
import { PSTACK_SKILLS_CONTENT } from "./pstack-skills-content.js";

const CATEGORIES = new Set(["core", "architecture", "principles", "quality", "verification", "communication"]);

describe("pstack-skills-content", () => {
	it("非空，字段齐全，名字唯一", () => {
		expect(PSTACK_SKILLS_CONTENT.length).toBeGreaterThan(0);
		const names = PSTACK_SKILLS_CONTENT.map((s) => s.id);
		expect(new Set(names).size).toBe(names.length);
		for (const skill of PSTACK_SKILLS_CONTENT) {
			expect(skill.id.trim()).not.toBe("");
			expect(skill.description.trim()).not.toBe("");
			expect(skill.content.trim()).not.toBe("");
			expect(CATEGORIES.has(skill.category)).toBe(true);
		}
	});
});

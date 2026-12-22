import { describe, expect, it } from "vitest";
import { sessionKeyOf } from "../shared/session.js";
import { LineageIndex } from "./lineage.js";

const A = sessionKeyOf("pi", "aaaaaaaa-0000-4000-8000-000000000001");
const B = sessionKeyOf("pi", "bbbbbbbb-0000-4000-8000-000000000002");
const C = sessionKeyOf("pi", "cccccccc-0000-4000-8000-000000000003");

describe("LineageIndex（血缘边表单源）", () => {
	it("写边后能查到父、深度与直接子会话数", () => {
		const index = new LineageIndex();
		index.setEdge(B, A, 1);
		index.setEdge(C, B, 1);
		expect(index.parentOf(B)).toEqual(A);
		expect(index.depthOf(B)).toBe(1);
		expect(index.depthOf(C)).toBe(2);
		expect(index.childCount(A)).toBe(1);
		expect(index.childCount(B)).toBe(1);
		expect(index.childCount(C)).toBe(0);
		expect(index.childrenOf(A).map((k) => k.id)).toEqual([B.id]);
	});

	it("改挂（re-parent）会摘掉旧父的边", () => {
		const index = new LineageIndex();
		index.setEdge(B, A, 1);
		index.setEdge(B, C, 1);
		expect(index.parentOf(B)).toEqual(C);
		expect(index.childCount(A)).toBe(0);
		expect(index.childCount(C)).toBe(1);
	});

	it("parent 缺省 = 摘边（脱离父子关系）", () => {
		const index = new LineageIndex();
		index.setEdge(B, A, 1);
		index.setEdge(B, undefined);
		expect(index.parentOf(B)).toBeUndefined();
		expect(index.depthOf(B)).toBe(0);
		expect(index.childCount(A)).toBe(0);
		expect(index.size()).toBe(0);
	});

	it("拒绝自环与环（A→B→A）", () => {
		const index = new LineageIndex();
		index.setEdge(A, A, 1);
		expect(index.parentOf(A)).toBeUndefined();
		index.setEdge(B, A, 1);
		index.setEdge(A, B, 1);
		expect(index.parentOf(A)).toBeUndefined();
		expect(index.parentOf(B)).toEqual(A);
	});

	it("id 判等大小写不敏感", () => {
		const index = new LineageIndex();
		index.setEdge(B, A, 1);
		const aUpper = sessionKeyOf("pi", A.id.toUpperCase());
		expect(index.childCount(aUpper)).toBe(1);
		expect(index.parentOf(sessionKeyOf("pi", B.id.toUpperCase()))).toEqual(A);
	});
});

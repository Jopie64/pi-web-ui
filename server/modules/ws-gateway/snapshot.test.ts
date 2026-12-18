import { describe, expect, it, vi } from "vitest";
import type { ServerMessage } from "../../../shared/protocol.js";
import { respondState, serializeShared } from "./snapshot.js";

describe("serializeShared", () => {
	it("同一消息对象复用缓存结果", () => {
		const msg = { type: "hello" } as unknown as ServerMessage;
		const first = serializeShared(msg);
		expect(serializeShared(msg)).toBe(first);
		expect(JSON.parse(first)).toEqual(msg);
	});
});

describe("respondState", () => {
	it("优先 respondWithSnapshot，没有出帧闸时整包 flush", () => {
		const snapshot = vi.fn();
		respondState({ respondWithSnapshot: snapshot } as never, () => {}, { force: true });
		expect(snapshot).toHaveBeenCalledWith(expect.any(Function), { force: true });

		const flush = vi.fn();
		respondState({ flushSnapshot: flush } as never, () => {});
		expect(flush).toHaveBeenCalledWith(true);
	});
});

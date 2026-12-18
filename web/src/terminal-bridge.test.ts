import { describe, expect, it, vi } from "vitest";
import { stripTerminalQueryRequests } from "../../shared/terminal-query.js";
import {
	makeTerminalBridge,
	MAX_TERM_BUFFER,
	setTerminalLinkState,
	subscribeTerminalLink,
	terminalLinkState,
	type TerminalWriter,
} from "./terminal-bridge.js";

function writer(over: Partial<TerminalWriter> = {}): TerminalWriter & { written: string[] } {
	const written: string[] = [];
	return {
		written,
		write: (d: string) => written.push(d),
		dispose: vi.fn(),
		...over,
	};
}

describe("终端链路状态", () => {
	it("状态变化通知订阅者；同值幂等；退订后不再通知", () => {
		setTerminalLinkState("reconnecting");
		const seen: string[] = [];
		const off = subscribeTerminalLink((s) => seen.push(s));
		setTerminalLinkState("open");
		setTerminalLinkState("open");
		setTerminalLinkState("reconnecting");
		off();
		setTerminalLinkState("open");
		expect(seen).toEqual(["open", "reconnecting"]);
		expect(terminalLinkState()).toBe("open");
	});

	it("单个订阅者抛错不影响其他订阅者", () => {
		setTerminalLinkState("reconnecting");
		const good = vi.fn();
		subscribeTerminalLink(() => {
			throw new Error("boom");
		});
		subscribeTerminalLink(good);
		setTerminalLinkState("open");
		expect(good).toHaveBeenCalledWith("open");
	});
});

describe("终端输出桥", () => {
	it("先到的输出会回放给后挂载的终端", () => {
		const bridge = makeTerminalBridge();
		bridge.write("conv", "t1", "hello");
		const w = writer();
		bridge.register("conv", "t1", w);
		expect(w.written).toEqual(["hello"]);
	});

	it("重放带 reset：先 reset，再写摘掉查询序列的内容；没有 reset 能力的 writer 直接跳过", () => {
		const bridge = makeTerminalBridge();
		const data = "x\x1b]10;?\x07y";
		bridge.write("conv", "t1", "old");
		bridge.write("conv", "t1", data, true);

		const w = writer({ reset: vi.fn() });
		bridge.register("conv", "t1", w);
		expect(w.reset).toHaveBeenCalledTimes(1);
		expect(w.written).toEqual([stripTerminalQueryRequests(data)]);

		const noReset = writer();
		bridge.register("conv", "t1", noReset);
		expect(noReset.written).toEqual([]);
	});

	it("clear 之后不再回放；范围 clear 只清对应归属", () => {
		const bridge = makeTerminalBridge();
		bridge.write("conv", "client-t", "c", false, "client");
		bridge.write("conv", "conv-t", "v", false, "conversation");
		bridge.clear("client");
		const clientWriter = writer();
		const convWriter = writer();
		bridge.register("", "client-t", clientWriter, "client");
		bridge.register("conv", "conv-t", convWriter, "conversation");
		expect(clientWriter.written).toEqual([]);
		expect(convWriter.written).toEqual(["v"]);
	});

	it("缓冲有上限，超出只保留尾部", () => {
		const bridge = makeTerminalBridge();
		bridge.write("conv", "t1", "a".repeat(MAX_TERM_BUFFER + 10));
		const w = writer();
		bridge.register("conv", "t1", w);
		expect(w.written[0]).toHaveLength(MAX_TERM_BUFFER);
	});

	it("reconcile 按范围丢掉已不存在的终端缓冲", () => {
		const bridge = makeTerminalBridge();
		bridge.write("conv", "gone", "x", false, "client");
		bridge.write("conv", "kept", "y", false, "client");
		bridge.reconcile("conv", [{ id: "kept", ownerKind: "client" }], "client");
		const gone = writer();
		const kept = writer();
		bridge.register("", "gone", gone, "client");
		bridge.register("", "kept", kept, "client");
		expect(gone.written).toEqual([]);
		expect(kept.written).toEqual(["y"]);
	});

	it("单个 writer 抛错不影响其他 writer 收到数据", () => {
		const bridge = makeTerminalBridge();
		const bad = writer({
			write: () => {
				throw new Error("gone");
			},
		});
		const good = writer();
		bridge.register("conv", "t1", bad);
		bridge.register("conv", "t1", good);
		bridge.write("conv", "t1", "data");
		expect(good.written).toEqual(["data"]);
	});
});

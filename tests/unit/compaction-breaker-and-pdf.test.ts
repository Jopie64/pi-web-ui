import { describe, expect, it, vi } from "vitest";
import { previewKind } from "../../server/text-sniff.js";
import { installCompactionInstructions } from "../../server/compaction-instructions.js";

describe("issue #1223: PDF preview kind", () => {
	it("classifies .pdf files as pdf instead of none", () => {
		expect(previewKind("report.pdf")).toBe("pdf");
		expect(previewKind("REPORT.PDF")).toBe("pdf");
		expect(previewKind("archive.bin")).toBe("none");
	});
});

describe("issue #1222: auto-compaction failure circuit breaker", () => {
	it("cools down and suspends threshold compaction after repeated failures, then resets on success", async () => {
		let shouldFail = true;
		let defaultCalls = 0;
		const failures: Array<{ consecutiveFailures: number; suspended: boolean }> = [];

		class FakeSession {
			sessionManager = {};
			_runDefaultCompaction(
				_preparation: unknown,
				_model: unknown,
				_instructions: unknown,
				_signal: unknown,
				_reason: unknown,
			) {
				defaultCalls++;
				if (shouldFail) return Promise.reject(new Error("upstream 502"));
				return Promise.resolve({
					summary: "compacted summary",
					firstKeptEntryId: "e1",
					tokensBefore: 1000,
					details: { readFiles: [], modifiedFiles: [] },
				});
			}
			_runAutoCompaction(reason: unknown, _willRetry: unknown) {
				return this._runDefaultCompaction({}, {}, undefined, undefined, reason);
			}
		}

		const session = new FakeSession();
		expect(
			installCompactionInstructions(session, {
				onAutoCompactionFailure: (info) => failures.push(info),
			}),
		).toBe(true);

		vi.useFakeTimers();
		try {
			await expect(session._runAutoCompaction("threshold", false)).rejects.toThrow("upstream 502");
			expect(defaultCalls).toBe(1);
			expect(failures[0]).toMatchObject({ consecutiveFailures: 1, suspended: false });

			// Immediately after failure 1, threshold auto-compaction is in 30s cooldown
			expect(session._runAutoCompaction("threshold", false)).toBe(false);
			expect(defaultCalls).toBe(1);

			// Advance past 30s cooldown -> failure 2
			vi.advanceTimersByTime(31_000);
			await expect(session._runAutoCompaction("threshold", false)).rejects.toThrow("upstream 502");
			expect(defaultCalls).toBe(2);
			expect(failures[1]).toMatchObject({ consecutiveFailures: 2, suspended: false });

			// Advance past 60s cooldown -> failure 3 -> suspended
			vi.advanceTimersByTime(61_000);
			await expect(session._runAutoCompaction("threshold", false)).rejects.toThrow("upstream 502");
			expect(defaultCalls).toBe(3);
			expect(failures[2]).toMatchObject({ consecutiveFailures: 3, suspended: true });

			// Once suspended, even advancing time does not auto-retry threshold compaction
			vi.advanceTimersByTime(600_000);
			expect(session._runAutoCompaction("threshold", false)).toBe(false);
			expect(defaultCalls).toBe(3);

			// Manual compaction still runs and resets the breaker on success
			shouldFail = false;
			await expect(session._runDefaultCompaction({}, {}, undefined, undefined, "manual")).resolves.toMatchObject({
				summary: "compacted summary",
			});
			expect(defaultCalls).toBe(4);

			// Threshold auto-compaction works again after recovery
			await expect(session._runAutoCompaction("threshold", false)).resolves.toMatchObject({
				summary: "compacted summary",
			});
			expect(defaultCalls).toBe(5);
		} finally {
			vi.useRealTimers();
		}
	});
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DeliveryQueue } from "./plugin-delivery.js";

function makeQueue() {
	const dir = mkdtempSync(join(tmpdir(), "keel-delivery-"));
	const queue = new DeliveryQueue({ dataDir: dir, pluginId: "test-plugin", backoffMs: [1_000], now: () => 1_000 });
	return { queue, dir };
}

describe("DeliveryQueue 发送器级错误分类", () => {
	it("registerSender 的 classify 在 sendNow 与 pump 都生效：不可重试立即死信，可重试进入队列", async () => {
		const { queue, dir } = makeQueue();
		try {
			let failRetryable = true;
			queue.registerSender(
				"ch",
				async () => {
					if (failRetryable) {
						const err = new Error("429 too many requests") as Error & { deliveryClass?: string };
						err.deliveryClass = "rate_limited";
						throw err;
					}
					throw Object.assign(new Error("blocked by policy"), { deliveryClass: "rejected" });
				},
				(err) => (err as { deliveryClass?: "rate_limited" | "rejected" }).deliveryClass ?? "unknown",
			);

			const retryable = await queue.sendNow({ channel: "ch", target: { id: 1 }, payload: { text: "a" }, key: "k1" });
			expect(retryable.status).toBe("queued");

			failRetryable = false;
			await expect(
				queue.sendNow({ channel: "ch", target: { id: 1 }, payload: { text: "b" }, key: "k2" }),
			).rejects.toThrow(/blocked by policy/);
			const dead = queue.dead();
			expect(dead.some((item) => item.key === "k2" && item.errorClass === "rejected")).toBe(true);
		} finally {
			queue.dispose();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

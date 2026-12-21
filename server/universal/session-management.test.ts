import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { UniversalSessionStore } from "./session-store.js";
import { UniversalAgentService } from "./universal-service.js";
import { pickInitialUniversalConversation, switchUniversalSession, type WorkspaceOpsHost } from "./workspace-ops.js";
import type { UniversalConversation } from "./universal-types.js";
import type { ServerMessage } from "../../shared/protocol.js";

const tempDirs: string[] = [];
function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-session-mgmt-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

function makeConv(overrides: Partial<UniversalConversation> & { id: string }): UniversalConversation {
	return {
		engine: "claude",
		cwd: "/repo/app",
		title: "Test",
		messages: [],
		createdAt: 1000,
		updatedAt: 2000,
		...overrides,
	};
}

describe("UniversalSessionStore.pinConversation", () => {
	it("updates pinned without mutating updatedAt", async () => {
		const dataDir = makeTempDir();
		const store = new UniversalSessionStore(dataDir, "claude");
		const conv = makeConv({ id: "uconv-1", updatedAt: 12345 });
		await store.saveConversation("/repo/app", conv);

		await store.pinConversation("/repo/app", "uconv-1", true);
		const reloaded = store.loadConversation("/repo/app", "uconv-1");
		expect(reloaded?.pinned).toBe(true);
		expect(reloaded?.updatedAt).toBe(12345);
	});
});

describe("pickInitialUniversalConversation", () => {
	it("skips subagent and held-elsewhere conversations", () => {
		const list = [makeConv({ id: "sub-1", isSubagent: true }), makeConv({ id: "held-1" }), makeConv({ id: "free-1" })];
		const picked = pickInitialUniversalConversation(list, (id) => id === "held-1");
		expect(picked?.id).toBe("free-1");
	});
});

describe("EngineSeatService.ownsSessionFile", () => {
	it("recognizes persisted universal conversation ids and rejects file paths", async () => {
		const dataDir = makeTempDir();
		const store = new UniversalSessionStore(dataDir, "claude");
		await store.saveConversation("/repo/app", makeConv({ id: "uconv-owned" }));

		const service = new UniversalAgentService({ cwd: "/repo/app", dataDir, engine: "claude" });
		expect(service.ownsSessionFile("uconv-owned")).toBe(true);
		expect(service.ownsSessionFile("uconv-missing")).toBe(false);
		expect(service.ownsSessionFile("/tmp/pi-sessions/foo.jsonl")).toBe(false);
	});
});

describe("switchUniversalSession", () => {
	it("emits transition_progress error when target session is not found", async () => {
		const sent: ServerMessage[] = [];
		const host = {
			engine: "claude",
			sandboxes: { assertAvailable: () => {}, getExecutionIdentity: () => undefined } as any,
			conversations: new Map<string, UniversalConversation>(),
			getCwd: () => "/repo/app",
			activateConversation: () => {},
			refreshSessions: async () => {},
			flushSnapshot: () => {},
			emitNotice: () => {},
			resolveConversationAcrossProjects: () => ({}),
			emitConversations: () => {},
			send: (msg: ServerMessage) => sent.push(msg),
		} as unknown as WorkspaceOpsHost;

		await switchUniversalSession(host, "uconv-nonexistent");
		expect(sent).toEqual([
			expect.objectContaining({
				type: "transition_progress",
				kind: "session",
				target: "uconv-nonexistent",
				phase: "error",
			}),
		]);
	});
});

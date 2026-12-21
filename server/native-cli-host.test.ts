import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conversation, ConversationRegistry } from "./core/runtime/kernel/conversation/index.js";
import { rebindSession } from "./core/runtime/domains/sessions/rebind.js";
import { NativeCliHost, type NativeCliHostTerminals } from "./native-cli-host.js";
import { persistNativeCliConfig } from "./native-cli.js";
import { persistNativeCliBinding } from "./native-cli-state.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

function createMockTerminals(opts: { failCreate?: boolean } = {}) {
	const createNativeCli = vi.fn(async (id: string, cwd: string) =>
		opts.failCreate ? null : ({ id, cwd, running: true, title: "Antigravity CLI" } as any),
	);
	const terminals: NativeCliHostTerminals = {
		createNativeCli,
		getNativeCliTerminal: () => undefined,
		detachNativeCli: vi.fn(),
		stopNativeCli: vi.fn(async () => {}),
		hasPersistentNativeCli: () => false,
	};
	return { terminals, createNativeCli };
}

describe("NativeCliHost.restore", () => {
	it("restores an agy CLI transcript with its persisted config, binding, and title", async () => {
		const dataDir = makeTempDir("native-cli-data-");
		const cwd = makeTempDir("native-cli-cwd-");
		const sessionDir = makeTempDir("native-cli-sessions-");
		const manager = SessionManager.create(cwd, sessionDir);
		const config = { preset: "agy" as const };
		persistNativeCliConfig(manager, config, "My Agy Task");
		persistNativeCliBinding(manager, {
			version: 1,
			key: "22222222-2222-4222-8222-222222222222",
			preset: "agy",
			cwd,
			nativeId: "11111111-1111-4111-8111-111111111111",
			seenEventIds: [],
		});
		const sessionFile = manager.getSessionFile()!;
		expect(existsSync(sessionFile)).toBe(true);

		const { terminals, createNativeCli } = createMockTerminals();
		const host = new NativeCliHost({
			dataDir,
			terminalsOf: () => terminals,
			emit: vi.fn(),
			publish: vi.fn(),
			refreshSessions: vi.fn(),
			remoteService: () => null,
		});

		const restored = await host.restore({
			conversationId: "c-9",
			sessionFile,
			cwd,
		});

		expect(restored).toEqual({
			terminalId: "cli-c-9",
			cwd,
			config: { preset: "agy" },
			title: "My Agy Task",
		});
		expect(createNativeCli).toHaveBeenCalledTimes(1);
		expect(createNativeCli).toHaveBeenCalledWith("cli-c-9", cwd, 100, 30, cwd, "My Agy Task", {
			nativeCli: { preset: "agy" },
		});
		expect(host.bindingKeyOf("c-9")).toBe("22222222-2222-4222-8222-222222222222");
		expect(terminals.nativeCliRuntime?.reference?.("cli-c-9")).toEqual({
			key: "22222222-2222-4222-8222-222222222222",
			nativeId: "11111111-1111-4111-8111-111111111111",
		});
	});

	it("returns undefined for non-CLI transcripts without launching a terminal", async () => {
		const dataDir = makeTempDir("native-cli-data-");
		const cwd = makeTempDir("native-cli-cwd-");
		const sessionDir = makeTempDir("native-cli-sessions-");
		const manager = SessionManager.create(cwd, sessionDir);
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "hello" }],
			timestamp: Date.now(),
		});
		const sessionFile = manager.getSessionFile()!;

		const { terminals, createNativeCli } = createMockTerminals();
		const host = new NativeCliHost({
			dataDir,
			terminalsOf: () => terminals,
			emit: vi.fn(),
			publish: vi.fn(),
			refreshSessions: vi.fn(),
			remoteService: () => null,
		});

		const restored = await host.restore({
			conversationId: "c-10",
			sessionFile,
			cwd,
		});

		expect(restored).toBeUndefined();
		expect(createNativeCli).not.toHaveBeenCalled();
		expect(host.bindingKeyOf("c-10")).toBeUndefined();
	});

	it("preserves the transcript file and cleans up memory when terminal creation fails", async () => {
		const dataDir = makeTempDir("native-cli-data-");
		const cwd = makeTempDir("native-cli-cwd-");
		const sessionDir = makeTempDir("native-cli-sessions-");
		const manager = SessionManager.create(cwd, sessionDir);
		persistNativeCliConfig(manager, { preset: "agy" }, "Agy CLI");
		const sessionFile = manager.getSessionFile()!;

		const { terminals } = createMockTerminals({ failCreate: true });
		const host = new NativeCliHost({
			dataDir,
			terminalsOf: () => terminals,
			emit: vi.fn(),
			publish: vi.fn(),
			refreshSessions: vi.fn(),
			remoteService: () => null,
		});

		await expect(host.restore({ conversationId: "c-11", sessionFile, cwd })).rejects.toThrow(
			"Native CLI process could not be created",
		);
		expect(existsSync(sessionFile)).toBe(true);
		expect(host.bindingKeyOf("c-11")).toBeUndefined();
	});
});

describe("rebindSession with restoreNativeCli", () => {
	it("skips SDK session ensure when restoreNativeCli claims the sessionFile", async () => {
		const registry = new ConversationRegistry<Conversation>();
		const ensure = vi.fn(async () => {});
		const close = vi.fn();
		const restoreNativeCli = vi.fn(async (conv: Conversation) => {
			conv.markAsCli();
			conv.rename("Restored Agy");
			return true;
		});

		const result = await rebindSession(
			{
				registry,
				sessions: { ensure, close },
				frames: { flush: vi.fn(), pushConversations: vi.fn() },
				createConversation: (init) => {
					const conv = new Conversation({
						id: `c-${registry.nextSeq()}`,
						clientId: "client-1",
						cwd: init.cwd,
						kind: init.kind ?? "user",
						title: init.title ?? "New",
						createdAt: 1,
						...(init.sessionFile ? { sessionFile: init.sessionFile } : {}),
					});
					registry.add(conv);
					return conv;
				},
				restoreNativeCli,
			},
			{ cwd: "/tmp/proj", sessionFile: "/tmp/proj/cli.jsonl" },
		);

		expect(restoreNativeCli).toHaveBeenCalledTimes(1);
		expect(ensure).not.toHaveBeenCalled();
		expect(result.conversation.meta.kind).toBe("cli");
		expect(result.conversation.meta.title).toBe("Restored Agy");
		expect(registry.activeId()).toBe(result.conversation.id);
	});
});

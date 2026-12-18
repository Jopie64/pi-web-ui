import { describe, expect, it } from "vitest";
import { reduceSnapshots } from "../../web/src/state/chat/reducer/snapshots";
import type { ChatState } from "../../web/src/state/chat/types";
import type { UiMessage, UiState } from "../../web/src/types";

function makeMsg(id: string, text = id): UiMessage {
	return { id, role: "assistant", content: [{ type: "text", text }] };
}

function makeUiState(conversationId: string, msgs: UiMessage[], extra?: Partial<UiState>): UiState {
	return {
		clientId: "c1",
		cwd: "/repo",
		sessionId: conversationId,
		sessionFile: conversationId,
		conversationId,
		rev: 1,
		messages: msgs,
		streamingMessage: null,
		isStreaming: false,
		turnTiming: null,
		isEphemeral: false,
		readOnly: false,
		draft: null,
		model: null,
		thinkingLevel: "off",
		availableThinkingLevels: ["off"],
		queue: { steering: [], followUp: [], entries: { steering: [], followUp: [] } },
		tools: [],
		version: 1,
		stats: {
			totalMessages: msgs.length,
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			contextUsage: { tokens: null, contextWindow: 1000, percent: null },
		},
		piConfigured: true,
		...extra,
	} as unknown as UiState;
}

function makeChatState(): ChatState {
	return {
		status: "open",
		ready: true,
		state: null,
		hostMetrics: null,
		liveOutputs: new Map(),
		toolStatuses: new Map(),
		notices: [],
		sessions: [],
		conversations: [],
		elsewhere: [],
		activeConversationId: "",
		projects: [],
		files: null,
		fileContent: null,
		fileChanged: null,
		models: [],
		modelsLoading: false,
		modelsConfig: [],
		providers: [],
		providerKeys: {},
		defaultModel: null,
		providerOAuthFlows: [],
		providerOAuthResults: {},
		installResult: null,
		pathCompletions: [],
		update: null,
		updatesAll: null,
		updatesSdk: null,
		widgets: [],
		statuses: [],
		dialog: null,
		settings: null,
		presets: [],
		extensions: [],
		commands: [],
		skills: [],
		terminals: [],
		activeTerminalId: null,
		mcpServers: [],
		mcpMarket: null,
		skillMarket: null,
		skillContent: null,
		plugins: [],
		pluginsEpoch: 0,
		pluginCatalog: [],
		pluginCatalogEpoch: 0,
		pluginPanelItems: [],
		pluginGrants: [],
		pluginPermissions: [],
		pluginData: {},
		pluginUpdates: null,
		pluginLogs: {},
		pluginUiToast: null,
		searchResults: null,
		searchPending: false,
		compactedView: null,
		schedulerTasks: [],
		transition: null,
		reaskConversationId: null,
		goalStatus: null,
		optimisticQueue: { adds: [], removes: [], echoPrompts: [] },
	} as unknown as ChatState;
}

describe("multi-conversation UiState cache", () => {
	it("caches visited conversations and restores immediately via switch_cached_state", () => {
		let s = makeChatState();
		const convA = makeUiState("a", [makeMsg("a1")]);
		const convB = makeUiState("b", [makeMsg("b1")]);

		s = reduceSnapshots(s, { type: "snapshot", state: convA })!;
		s = reduceSnapshots(s, { type: "snapshot", state: convB })!;
		expect(s.state?.conversationId).toBe("b");
		expect(s.cachedStates?.a?.messages[0]?.id).toBe("a1");

		s = reduceSnapshots(s, { type: "switch_cached_state", conversationId: "a" })!;
		expect(s.state?.conversationId).toBe("a");
		expect(s.activeConversationId).toBe("a");
		expect(s.transition).toBeNull();
	});

	it("marks a restored cached snapshot as unconfirmed until a live snapshot/delta lands", () => {
		let s = makeChatState();
		s = reduceSnapshots(s, { type: "snapshot", state: makeUiState("a", [makeMsg("a1")], { isStreaming: true }) })!;
		expect(s.stateFromCache).toBe(false);
		s = reduceSnapshots(s, { type: "snapshot", state: makeUiState("b", [makeMsg("b1")]) })!;

		s = reduceSnapshots(s, { type: "switch_cached_state", conversationId: "a" })!;
		expect(s.stateFromCache).toBe(true);
		expect(s.state?.isStreaming).toBe(true);

		s = reduceSnapshots(s, { type: "snapshot", state: makeUiState("a", [makeMsg("a1")], { rev: 4 }) })!;
		expect(s.stateFromCache).toBe(false);
	});

	it("preserves already-loaded earlier messages when a windowed snapshot arrives after switching back", () => {
		let s = makeChatState();
		const msgs = [makeMsg("m0"), makeMsg("m1"), makeMsg("m2"), makeMsg("m3")];
		const fullA = makeUiState("a", msgs, { historyStart: 0, historyTotal: 4, historyGeneration: "g1" });
		s = reduceSnapshots(s, { type: "snapshot", state: fullA })!;

		const convB = makeUiState("b", [makeMsg("b1")]);
		s = reduceSnapshots(s, { type: "snapshot", state: convB })!;

		const windowedA = makeUiState("a", msgs.slice(2), {
			rev: 2,
			historyStart: 2,
			historyTotal: 4,
			historyGeneration: "g1",
		});
		s = reduceSnapshots(s, { type: "snapshot", state: windowedA })!;
		expect(s.state?.messages.map((m) => m.id)).toEqual(["m0", "m1", "m2", "m3"]);
		expect(s.state?.historyStart).toBe(0);
	});
});

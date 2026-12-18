import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { createElement } from "react";
import "../../web/src/styles.css";
import { MessageList } from "../../web/src/components/MessageList.js";
import { TemplateProvider } from "../../web/src/components/PromptTemplates.js";
import { resetAppGlobals, setAppGlobals } from "../../web/src/app-globals.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { saveQuietModeSettings } from "../../web/src/quiet-mode.js";
import { makeAssistantMessage, makeToolResultMessage, makeUiState, makeUserMessage } from "./golden-snapshots.js";
import { assertNoHorizontalOverflow, assertVisibleGeometry, setViewport } from "./layout-assertions.js";

function renderMessageList(
	state: ReturnType<typeof makeUiState>,
	opts: { liveOutputs?: Map<string, { toolName: string; text: string }> } = {},
) {
	setAppGlobals({ ready: true });
	return render(
		createElement(
			"div",
			{ className: "app-shell", style: { height: "100vh", display: "flex", flexDirection: "column" } },
			createElement(
				LanguageProvider,
				null,
				createElement(TemplateProvider, {
					currentModelId: null,
					children: createElement(MessageList, {
						state,
						liveOutputs: opts.liveOutputs ?? new Map(),
						toolStatuses: new Map(),
						active: true,
					}),
				}),
			),
		),
	);
}

describe("MessageList 真实浏览器流式与多端排版测试", () => {
	afterEach(() => {
		saveQuietModeSettings({ enabled: false, style: "fold" });
		resetAppGlobals();
	});

	it("手机视口 (390x844) 下超长路径与代码块不撑破横向视口", async () => {
		const { width } = await setViewport("mobile");
		const longPath =
			"/Volumes/P/project/pi-web-ui/very/deep/nested/directory/with_unbreakable_segment_name_1234567890.ts";
		const state = makeUiState({
			messages: [
				makeUserMessage("u1", `请检查 ${longPath}`),
				makeAssistantMessage("a1", [
					{
						type: "text",
						text: `已定位到 \`${longPath}\`：\n\n\`\`\`ts\nexport const veryLongIdentifierNameThatMustScrollInsidePreBlockNotPage = "${longPath}";\n\`\`\``,
					},
				]),
			],
		});

		await renderMessageList(state);
		await expect.element(page.getByText(/已定位到/)).toBeVisible();
		assertNoHorizontalOverflow(width);
	});

	it("窄屏视口 (640x800) 下流式消息与工具胶囊具备真实排版尺寸", async () => {
		const { width } = await setViewport("narrow");
		const liveOutputs = new Map([["tc-1", { toolName: "bash", text: "running vitest..." }]]);
		const state = makeUiState({
			isStreaming: true,
			streamingMessage: makeAssistantMessage("a-stream", [
				{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "npm run test:browser" } },
				{ type: "text", text: "正在运行浏览器测试，请稍候..." },
			]),
		});

		await renderMessageList(state, { liveOutputs });
		const textNode = page.getByText(/正在运行浏览器测试/);
		await expect.element(textNode).toBeVisible();
		assertVisibleGeometry(await textNode.element(), width);
		assertNoHorizontalOverflow(width);
	});

	it("安静模式开启时折叠纯工具中间轮，只保留每轮最终回复", async () => {
		await setViewport("desktop");
		saveQuietModeSettings({ enabled: true, style: "fold" });
		const state = makeUiState({
			messages: [
				makeUserMessage("u1", "帮我看下配置"),
				makeAssistantMessage("a-tool-only", [
					{ type: "toolCall", id: "tc-2", name: "read", arguments: { path: "package.json" } },
				]),
				makeToolResultMessage("tr-2", "tc-2", "read", '{"name":"keel-agent"}'),
				makeAssistantMessage("a-final", [{ type: "text", text: "配置已确认完成。" }]),
			],
		});

		await renderMessageList(state);
		await expect.element(page.getByText(/配置已确认完成/)).toBeVisible();
		await expect.element(page.getByText(/帮我看下配置/).first()).toBeVisible();
	});
});

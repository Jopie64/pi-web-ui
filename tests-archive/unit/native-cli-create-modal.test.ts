// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BarItem } from "../../web/src/components/BarItem";
import { NativeCliCreateModal, type NativeCliCreateModalProps } from "../../web/src/components/NativeCliCreateModal";
import { BUILTIN_UI_ITEMS } from "../../web/src/ui-slots";
import { resetAppGlobals } from "../../web/src/app-globals";

let root: Root;
let container: HTMLDivElement;
let props: NativeCliCreateModalProps;
const mount = (node: ReactNode) => act(() => root.render(node));
const renderModal = (updates: Partial<NativeCliCreateModalProps> = {}) => {
	props = { ...props, ...updates };
	mount(createElement(NativeCliCreateModal, props));
};
const click = (button: HTMLButtonElement) => act(() => button.click());
const input = (selector: string, value: string) => {
	const element = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
	const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
	act(() => {
		Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
		element.dispatchEvent(new Event("input", { bubbles: true }));
	});
};
const submit = () =>
	act(() => document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
const submitButton = () => document.querySelector<HTMLButtonElement>('form button[type="submit"]')!;
const remoteCwd = "ssh://alice@build.example:2222/home/alice/project space";
const anotherRemoteCwd = `${remoteCwd}/other`;
const flush = () => act(async () => {});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const discoveryUrl = (cwd: string) => `/api/native-cli/discovery?cwd=${encodeURIComponent(cwd)}`;
/** 远端探测回执：自定义 CLI 只关心 tmux 保活能力，引擎清单在这里没有意义。 */
const probe = (persistence?: { available: boolean; error?: string }, cwd = remoteCwd) =>
	json({ target: "ssh", cwd, clis: [], ...(persistence ? { persistence } : {}) });
const savedPayloads = () =>
	vi
		.mocked(fetch)
		.mock.calls.filter(([url]) => String(url).startsWith("/api/custom-clis"))
		.map(([, init]) => JSON.parse(String((init as RequestInit).body)));

beforeEach(() => {
	(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
	resetAppGlobals();
	vi.stubGlobal("fetch", vi.fn());
	// 默认：自定义 CLI 保存成功、远端 tmux 可用。Promise 化让调用方自己决定何时落地。
	vi.mocked(fetch).mockImplementation(async (url) =>
		String(url).startsWith("/api/custom-clis") ? json({ clis: [] }) : probe({ available: true }),
	);
	localStorage.setItem("pi-web-ui:lang", "en");
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	props = { cwd: "/project", onClose: vi.fn(), onCreate: vi.fn() };
});
afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
	resetAppGlobals();
});

describe("新建 CLI 对话 = 新建自定义 CLI 表单", () => {
	const checkbox = () =>
		document.querySelector<HTMLInputElement>('input[name="executable"] ~ *, form [type="checkbox"]');
	const keepAliveBox = () => document.querySelector<HTMLInputElement>('.native-cli-persistence input[type="checkbox"]');
	const rememberBox = () =>
		document.querySelector<HTMLInputElement>('.native-cli-create-remember input[type="checkbox"]');

	it("直接给表单，不再列引擎清单：本机创建也不做任何探测", () => {
		renderModal();
		expect(document.querySelector(".native-cli-create-option")).toBeNull();
		expect(document.querySelector(".native-cli-create-hint")).not.toBeNull();
		expect(document.querySelector<HTMLInputElement>('input[name="executable"]')).not.toBeNull();
		expect(document.querySelector<HTMLTextAreaElement>('textarea[name="args"]')).not.toBeNull();
		expect(fetch).not.toHaveBeenCalled();
		expect(keepAliveBox()).toBeNull();
		expect(checkbox()).not.toBeNull();
	});

	it("可执行文件为空不能启动；参数逐行字面透传并默认记入「我的 CLI」", () => {
		renderModal();
		submit();
		expect(props.onCreate).not.toHaveBeenCalled();
		expect(submitButton().disabled).toBe(true);
		input('input[name="executable"]', "  C:\\Program Files\\tool.exe  ");
		input('textarea[name="args"]', "--name\nhello world\n; echo literal");
		expect(submitButton().disabled).toBe(false);
		submit();
		expect(props.onCreate).toHaveBeenCalledExactlyOnceWith({
			preset: "custom",
			executable: "C:\\Program Files\\tool.exe",
			args: ["--name", "hello world", "; echo literal"],
		});
		expect(rememberBox()?.checked).toBe(true);
		expect(savedPayloads()).toEqual([
			{ executable: "C:\\Program Files\\tool.exe", args: ["--name", "hello world", "; echo literal"] },
		]);
	});

	it("显示名一起存；取消「记入我的 CLI」就不写库，但照样启动", () => {
		renderModal();
		input('input[name="executable"]', "/opt/agent");
		input('input[name="cliName"]', "  本地 agent  ");
		submit();
		expect(savedPayloads()).toEqual([{ name: "本地 agent", executable: "/opt/agent", args: [] }]);

		act(() => rememberBox()!.click());
		input('textarea[name="args"]', "--fast");
		submit();
		expect(savedPayloads()).toHaveLength(1);
		expect(props.onCreate).toHaveBeenLastCalledWith({ preset: "custom", executable: "/opt/agent", args: ["--fast"] });
	});

	it("保存失败不阻塞启动", async () => {
		vi.mocked(fetch).mockRejectedValue(new Error("offline"));
		renderModal();
		input('input[name="executable"]', "/opt/agent");
		submit();
		expect(props.onCreate).toHaveBeenCalledExactlyOnceWith({
			preset: "custom",
			executable: "/opt/agent",
			args: [],
		});
		await flush();
	});

	it("创建中（disabled）整个表单不可提交", () => {
		renderModal({ disabled: true });
		input('input[name="executable"]', "/opt/agent");
		expect(submitButton().disabled).toBe(true);
		submit();
		expect(props.onCreate).not.toHaveBeenCalled();
	});
});

describe("SSH 远端：只探测 tmux 保活能力", () => {
	const keepAliveBox = () => document.querySelector<HTMLInputElement>('.native-cli-persistence input[type="checkbox"]');

	it("探测可用才允许勾选，勾了才带 keepAlive", async () => {
		renderModal({ cwd: remoteCwd });
		expect(fetch).toHaveBeenCalledExactlyOnceWith(discoveryUrl(remoteCwd), { signal: expect.any(AbortSignal) });
		expect(keepAliveBox()?.disabled).toBe(true);
		await flush();
		expect(keepAliveBox()?.disabled).toBe(false);
		expect(keepAliveBox()?.checked).toBe(false);
		input('input[name="executable"]', "/opt/remote/agent");
		act(() => keepAliveBox()!.click());
		submit();
		expect(props.onCreate).toHaveBeenCalledExactlyOnceWith({
			preset: "custom",
			executable: "/opt/remote/agent",
			args: [],
			keepAlive: true,
		});
	});

	it("缺 tmux 时给出原因、复选框不可点，不空口承诺保活", async () => {
		vi.mocked(fetch).mockResolvedValue(probe({ available: false, error: "tmux: not found on remote host" }));
		renderModal({ cwd: remoteCwd });
		await flush();
		expect(keepAliveBox()?.disabled).toBe(true);
		expect(document.querySelector(".native-cli-persistence")?.textContent).toContain("tmux: not found on remote host");
		input('input[name="executable"]', "/opt/remote/agent");
		submit();
		expect(props.onCreate).toHaveBeenCalledExactlyOnceWith({
			preset: "custom",
			executable: "/opt/remote/agent",
			args: [],
		});
	});

	it("探测失败给出信任提示，重试后恢复；重试期间不允许勾选", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(json({ error: "SSH host is not trusted" }, 502))
			.mockResolvedValueOnce(probe({ available: true }));
		renderModal({ cwd: remoteCwd });
		await flush();
		const alert = document.querySelector('[role="alert"]')!;
		expect(alert.textContent).toContain("SSH host is not trusted");
		expect(alert.textContent).toContain(
			"Connect through the SSH workspace flow to trust and connect to this host, then retry.",
		);
		expect(keepAliveBox()?.disabled).toBe(true);
		click(alert.querySelector("button")!);
		expect(document.querySelector('[role="alert"]')).toBeNull();
		expect(keepAliveBox()?.disabled).toBe(true);
		await flush();
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(keepAliveBox()?.disabled).toBe(false);
	});

	it("探测结果不是本目录的远端回执就按失败处理", async () => {
		vi.mocked(fetch).mockResolvedValue(probe({ available: true }, "ssh://other@host:22/wrong"));
		renderModal({ cwd: remoteCwd });
		await flush();
		expect(document.querySelector('[role="alert"]')?.textContent).toContain("Remote CLI detection failed");
		expect(keepAliveBox()?.disabled).toBe(true);
		expect(document.querySelector<HTMLButtonElement>('[role="alert"] button')!.disabled).toBe(false);
	});

	it("换目录 / 关闭 / 卸载都中止探测，迟到结果不落地", async () => {
		const pending: Array<(response: Response) => void> = [];
		vi.mocked(fetch).mockImplementation(
			() =>
				new Promise((resolve) => {
					pending.push(resolve);
				}),
		);
		renderModal({ cwd: remoteCwd });
		const firstSignal = vi.mocked(fetch).mock.calls[0][1]!.signal!;
		renderModal({ cwd: anotherRemoteCwd });
		expect(firstSignal.aborted).toBe(true);
		const secondSignal = vi.mocked(fetch).mock.calls[1][1]!.signal!;
		await act(async () => pending[0](probe({ available: true })));
		expect(keepAliveBox()?.disabled).toBe(true);
		await act(async () => pending[1](probe({ available: true }, anotherRemoteCwd)));
		expect(keepAliveBox()?.disabled).toBe(false);
		click(document.querySelector<HTMLButtonElement>(".modal-close")!);
		expect(props.onClose).toHaveBeenCalledOnce();
		expect(secondSignal.aborted).toBe(true);
		renderModal({ cwd: remoteCwd });
		const unmountSignal = vi.mocked(fetch).mock.calls[2][1]!.signal!;
		mount(null);
		expect(unmountSignal.aborted).toBe(true);
	});

	it("远端工作区地址与自定义命令提示照实显示", async () => {
		renderModal({ cwd: remoteCwd });
		await flush();
		const location = document.querySelector(".native-cli-create-cwd")!;
		expect(location.getAttribute("title")).toBe(remoteCwd);
		expect(location.textContent).toContain("Runs on SSH alice@build.example:2222");
		expect(location.textContent).toContain("Remote directory: /home/alice/project space");
		expect(document.body.textContent).toContain("Remote executable path or command");
		expect(document.querySelector<HTMLInputElement>('input[name="executable"]')).not.toBeNull();
	});
});

describe("长路径单行省略", () => {
	const longCwd = "/Users/alice/workspaces/2026/pi-web-ui-monorepo/apps/desktop-shell";

	it("工作目录单行省略，完整目录留在 title", () => {
		renderModal({ cwd: longCwd });
		const cwd = document.querySelector(".native-cli-create-cwd")!;
		expect(cwd.textContent).toContain("desktop-shell");
		expect(cwd.textContent!.length).toBeLessThan(longCwd.length);
		expect(cwd.getAttribute("title")).toBe(longCwd);
	});
});

describe("retired CLI view tabs", () => {
	it("removes the old CLI slot and renders neither legacy tab in any bar", () => {
		expect(BUILTIN_UI_ITEMS.some((entry) => entry.id === "host:native-cli")).toBe(false);
		// 新建 CLI 的顶栏按钮也已退役：侧栏入口是唯一来源，布局里不会留幽灵条目。
		expect(BUILTIN_UI_ITEMS.some((entry) => entry.id === "host:new-cli")).toBe(false);
		for (const bar of ["top", "bottom", "left", "right"] as const) {
			for (const id of ["host:chat", "host:native-cli"]) {
				for (const view of ["chat", "native-cli"] as const) {
					mount(
						createElement(BarItem, {
							entry: {
								id,
								slot: "topbar.primary",
								source: "host",
								kind: "view",
								label: id,
								order: 21,
								align: "end",
								hidden: false,
								userOverrides: [],
								arrangedBy: [],
							},
							bar,
							view,
							chat: { state: null } as any,
						}),
					);
					expect(container.textContent).toBe("");
				}
			}
		}
	});

	const chatEntry = {
		id: "host:chat",
		slot: "topbar.primary" as const,
		source: "host" as const,
		kind: "view" as const,
		label: "chat",
		order: 21,
		align: "end" as const,
		hidden: false,
		userOverrides: [],
		arrangedBy: [],
	};

	it("keeps a return-to-chat action available from auxiliary views", () => {
		const onViewChange = vi.fn();
		// canvas / 设备是真的换页（聊天区被顶掉了），必须留一个回到对话的入口。
		// 工作树不是换页视图而是浮层（WorktreeModal）：`view` 始终留在 chat，不在这里。
		for (const view of ["canvas", "devices"] as const) {
			mount(
				createElement(BarItem, {
					entry: chatEntry,
					bar: "top",
					view,
					onViewChange,
					chat: { state: null } as any,
				}),
			);
			const button = container.querySelector<HTMLButtonElement>("button")!;
			expect(button).not.toBeNull();
			click(button);
			expect(onViewChange).toHaveBeenLastCalledWith("chat");
		}
	});

	it("hides it for terminal / git: those are toggle panels, chat never left the middle", () => {
		for (const view of ["terminal", "git"] as const) {
			mount(
				createElement(BarItem, {
					entry: chatEntry,
					bar: "top",
					view,
					onViewChange: vi.fn(),
					chat: { state: null } as any,
				}),
			);
			expect(container.querySelector("button")).toBeNull();
		}
	});
});

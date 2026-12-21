/**
 * 插件出网请求（pluginNetFetch）：重定向、超时与错误归一。
 * 从 server/plugins.ts 拆出。
 */

const NET_FETCH_MAX_REDIRECTS = 5;

export interface PluginNetFetchInit {
	method?: string;
	headers?: Record<string, string>;
	body?: string;
}

export type PluginNetFetchResult = { ok: true; status: number; text: string } | { ok: false; error: string };

type FetchResponse = Awaited<ReturnType<typeof globalThis.fetch>>;
type FetchLike = (input: string, init?: RequestInit) => Promise<FetchResponse>;

export async function pluginNetFetch(
	url: string,
	init: PluginNetFetchInit | undefined,
	deps: {
		hostAllowed: (hostname: string) => boolean;
		fetchImpl: FetchLike;
		timeoutMs?: number;
	},
): Promise<PluginNetFetchResult> {
	const deadline = Date.now() + Math.max(1000, Number(deps.timeoutMs ?? 15_000));
	let current = String(url ?? "");
	let method = init?.method;
	let headers: Record<string, string> | undefined = init?.headers;
	let body = init?.body;
	for (let hop = 0; ; hop++) {
		let u: URL;
		try {
			u = new URL(current);
		} catch {
			return { ok: false, error: `net: 无效 URL ${current}` };
		}
		if (u.protocol !== "http:" && u.protocol !== "https:") {
			return { ok: false, error: `net: 不支持的协议 ${u.protocol}` };
		}
		if (!deps.hostAllowed(u.hostname.toLowerCase())) {
			return {
				ok: false,
				error: `net: 主机 ${u.hostname} 未授权（manifest.netAllowlist 或 host.requestPermission 申请）`,
			};
		}
		if (body !== undefined && Buffer.byteLength(String(body), "utf8") > 1024 * 1024) {
			return { ok: false, error: "net: body 超过 1MB 上限" };
		}
		let res: FetchResponse;
		try {
			res = await deps.fetchImpl(current, {
				...(method ? { method } : {}),
				...(headers ? { headers } : {}),
				...(body !== undefined ? { body } : {}),
				redirect: "manual",
				signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())),
			});
		} catch (err) {
			return { ok: false, error: (err as Error).message };
		}
		if (res.status >= 300 && res.status < 400) {
			const loc = res.headers.get("location");
			if (loc) {
				if (hop >= NET_FETCH_MAX_REDIRECTS) {
					return { ok: false, error: `net: 重定向超过 ${NET_FETCH_MAX_REDIRECTS} 跳上限` };
				}
				let next: URL;
				try {
					next = new URL(loc, u);
				} catch {
					return { ok: false, error: `net: 重定向目标无效 ${loc}` };
				}
				if (next.hostname.toLowerCase() !== u.hostname.toLowerCase() && headers) {
					const stripped: Record<string, string> = {};
					for (const [k, v] of Object.entries(headers)) {
						const key = k.toLowerCase();
						if (key === "authorization" || key === "cookie") continue;
						stripped[k] = v;
					}
					headers = stripped;
				}
				if (res.status === 303) {
					method = "GET";
					body = undefined;
				}
				current = next.toString();
				continue;
			}
		}
		try {
			const text = (await res.text()).slice(0, 512 * 1024);
			return { ok: true, status: res.status, text };
		} catch (err) {
			return { ok: false, error: (err as Error).message };
		}
	}
}

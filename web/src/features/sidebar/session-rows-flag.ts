/**
 * 会话行数据源开关（P1b-2：**默认开**，秒回滚）。
 *
 * 侧栏改用 `session_rows` 帧（一条会话一行）当数据源，经 `session-rows-bridge.ts` 喂给现有行组件；
 * 老的两条帧路径仍然在，回滚只要显式关掉：
 * - 控制台：`localStorage.setItem("keel:session-rows", "0")` 然后刷新；
 * - URL：`?session_rows=0`（会写进 localStorage）。
 * 重新打开：`localStorage.setItem("keel:session-rows", "1")` / `?session_rows=1`。
 *
 * 兜底：服务端还没发过 `session_rows`（`sessionRows` 为空 / 未定义）时自动退回旧路径 —— 老服务端 / 断线首帧都不会空栏。
 * P2 删掉旧模型后，本开关与桥一起删。
 */
const FLAG_KEY = "keel:session-rows";

export function sessionRowsFlagEnabled(): boolean {
	try {
		const stored = typeof localStorage !== "undefined" ? localStorage.getItem(FLAG_KEY) : null;
		if (stored === "0") return false;
		if (stored === "1") return true;
		if (typeof location !== "undefined") {
			const param = new URLSearchParams(location.search).get("session_rows");
			if (param === "0") {
				localStorage.setItem(FLAG_KEY, "0");
				return false;
			}
			if (param === "1") {
				localStorage.setItem(FLAG_KEY, "1");
				return true;
			}
		}
	} catch {}
	return true;
}

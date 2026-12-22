/**
 * 会话行数据源开关（P1b-2 第 2 步，默认关）。
 *
 * 打开方式（二选一，秒回滚）：
 * - 控制台：`localStorage.setItem("keel:session-rows", "1")` 然后刷新；
 * - URL：`?session_rows=1`（会写进 localStorage，之后一直生效）。
 * 关掉：`localStorage.removeItem("keel:session-rows")`。
 *
 * 作用：侧栏改用 `session_rows` 帧（一条会话一行）当数据源，经 `session-rows-bridge.ts` 喂给现有行组件。
 * P2 删掉旧模型后，本开关与桥一起删。
 */
const FLAG_KEY = "keel:session-rows";

export function sessionRowsFlagEnabled(): boolean {
	try {
		if (typeof localStorage !== "undefined" && localStorage.getItem(FLAG_KEY) === "1") return true;
		if (typeof location !== "undefined") {
			const param = new URLSearchParams(location.search).get("session_rows");
			if (param === "1") {
				localStorage.setItem(FLAG_KEY, "1");
				return true;
			}
		}
	} catch {}
	return false;
}

/**
 * 协议版本（前端视图）。
 *
 * 版本号只有一份：`shared/protocol-version.ts`。前端与桌面壳都从这里取，
 * 改版本号只改服务端一处，避免两侧手写同一个数字后悄悄错位（守卫：
 * `scripts/check-protocol-sync.mjs`）。
 */
export { PROTOCOL_VERSION } from "../../shared/protocol-version.js";

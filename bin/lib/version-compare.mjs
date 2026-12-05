// AUTO-GENERATED FILE — 不要手改。
// 来源：shared/version-compare.ts（npm run build:server 编译产物整份搬运）
// 重新生成：npm run gen:bin-mirrors（npm run build:server 末尾也会跑）
// 守卫：tests/unit/bin-mirror.test.ts 与 dist/shared/version-compare.js 逐字节比对，漂移即红。
/**
 * 版本号比较（单源）。服务端更新检查、插件/引擎更新、桌面壳的内核与运行时升级、
 * `bin`/`scripts` 的自升级脚本都读这一份——语义基线取「完整 semver 序」
 * （主/次/补丁 → 预发布比同号正式版低 → 预发布按段比较，数字段 < 字母段）。
 *
 * 为什么必须一份：这条判定在仓库里曾有 8 份实现，且语义已经分叉——
 * - `server/update-check.ts` 只比三段数字（`1.0.0-rc.1` 与 `1.0.0` 判等）；
 * - `desktop/runtime-manifest.ts` 直接丢掉预发布标签（同样的判等）；
 * - 于是「已装 `1.0.0-rc.1`、清单是 `1.0.0`」会被防降级闸门判成「不更高」而**拒绝升级**，
 *   预发布版永远升不到正式版；而插件更新那条线用完整语义又判「有新版」——同一个版本对两种答案。
 *
 * 宽容策略：非法/空版本按数值 0 处理（`compareVersions("", "") === 0`、`"x.y.z" === "0.0.0"`），
 * 因为调用方拿到的版本号来自 CLI 自报与 registry，不该因为一个怪串把整轮更新检查弄崩。
 * 需要**报错**的调用方（`keel upgrade` 明确拒绝非法 semver）自己先用 `parseSemver()` 校验。
 *
 * 纯模块：不碰 IO / 进程 / 环境，服务端、桌面壳、bin/scripts 镜像件共用同一份源码。
 */
/** 严格解析：`v1.2.3-rc.1+build` → `{core:[1,2,3], prerelease:["rc","1"]}`；不合法返回 null。 */
export function parseSemver(value) {
	const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(value ?? "").trim());
	if (!match) return null;
	return {
		core: [Number(match[1]), Number(match[2]), Number(match[3])],
		prerelease: match[4] ? match[4].split(".") : [],
	};
}
function coreSegments(value) {
	return String(value ?? "")
		.trim()
		.replace(/^[vV]/, "")
		.split("+")[0]
		.split("-")[0]
		.split(".")
		.map((part) => Number.parseInt(part, 10) || 0);
}
function prereleaseOf(value) {
	const clean = String(value ?? "")
		.trim()
		.replace(/^[vV]/, "")
		.split("+")[0];
	const dash = clean.indexOf("-");
	return dash >= 0 ? clean.slice(dash + 1) : null;
}
/** 1 = a 更高，-1 = b 更高，0 = 相同。 */
export function compareVersions(a, b) {
	const cleanA = String(a ?? "").trim();
	const cleanB = String(b ?? "").trim();
	if (cleanA === cleanB) return 0;
	const segsA = coreSegments(cleanA);
	const segsB = coreSegments(cleanB);
	const maxLen = Math.max(segsA.length, segsB.length);
	for (let i = 0; i < maxLen; i += 1) {
		const x = segsA[i] ?? 0;
		const y = segsB[i] ?? 0;
		if (x !== y) return x > y ? 1 : -1;
	}
	const preA = prereleaseOf(cleanA);
	const preB = prereleaseOf(cleanB);
	if (preA === null && preB !== null) return 1;
	if (preA !== null && preB === null) return -1;
	if (preA === null || preB === null) return 0;
	const partsA = preA.split(".");
	const partsB = preB.split(".");
	const maxPreLen = Math.max(partsA.length, partsB.length);
	for (let i = 0; i < maxPreLen; i += 1) {
		const pa = partsA[i];
		const pb = partsB[i];
		if (pa === undefined) return -1;
		if (pb === undefined) return 1;
		if (pa === pb) continue;
		const isNumA = /^\d+$/.test(pa);
		const isNumB = /^\d+$/.test(pb);
		if (isNumA && isNumB) {
			const diff = Number.parseInt(pa, 10) - Number.parseInt(pb, 10);
			if (diff !== 0) return diff > 0 ? 1 : -1;
			continue;
		}
		// semver：数字标识符总低于字母标识符。
		if (isNumA !== isNumB) return isNumA ? -1 : 1;
		return pa > pb ? 1 : -1;
	}
	return 0;
}
/** 便捷判定：`candidate` 是否比 `current` 新（更新检查、防降级闸门都该用它表达意图）。 */
export function isNewerVersion(candidate, current) {
	return compareVersions(candidate, current) > 0;
}

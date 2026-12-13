#!/usr/bin/env node
/**
 * 发版用「外部 pin」的探活清单（定时工作流 `.github/workflows/pin-drift.yml` 跑它）。
 *
 * 为什么必须有：发版依赖的重点不是本仓库代码，而是几处别人家 URL 上的固定文件
 * —— FFmpeg autobuild、busybox、Termux 的 proot / libtalloc / libandroid-shmem、Node 镜像。
 * 上游会定期清理旧 autobuild，URL 一 404，问题要到「构建/出包」那一步才炸：
 * 0.134.0 就是两条 pin 同时腐烂（FFmpeg autobuild 整条 release 被删、proot 旧版本下架），
 * 而当时只看 CI 是绿的（发版工作流不在 CI 档位里）。
 *
 * 口径：
 * - **值只从单源读**，不在这里另写一份版本号（本文件出现硬编码版本号就是第二个真相源）；
 * - 任何一条探不通 → exit 1，让漂移在发版前就红，而不是发版时才发现；
 * - 探活是 HEAD + 跟随重定向；上游对 HEAD 返回 405/403 时退回 Range: bytes=0-0 的 GET。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const readJson = (rel) => JSON.parse(readFileSync(join(root, rel), "utf8"));

/** 从 `${NAME:-默认值}` 里读默认值：与 `build-runtime.sh` 的可覆盖写法保持同一份真相。 */
function shellPin(text, name) {
	const match = text.match(new RegExp(`\\$\\{${name}:-([^}]+)\\}`));
	if (!match) throw new Error(`build-runtime.sh 里找不到 ${name} 的默认值`);
	return match[1];
}

function collectPins() {
	const ffmpeg = readJson("scripts/ffmpeg-build.json");
	const bash = readJson("scripts/bash-build.json");
	const runtime = readFileSync(join(root, "mobile/local-engine/runtime/build-runtime.sh"), "utf8");

	const prootVersion = shellPin(runtime, "PROOT_VERSION");
	const prootPool = shellPin(runtime, "PROOT_POOL_URL");
	const termuxPool = shellPin(runtime, "TERMUX_POOL_BASE");
	const tallocVersion = shellPin(runtime, "LIBTALLOC_VERSION");
	const shmemVersion = shellPin(runtime, "LIBSHMEM_VERSION");
	const nodeVersion = shellPin(runtime, "NODE_VERSION");
	const nodeMirror = shellPin(runtime, "MIRROR_NODE");

	const pins = [
		{ label: "ffmpeg autobuild (win32-x64)", url: ffmpeg.url, source: "scripts/ffmpeg-build.json" },
		{ label: "busybox-w32 (Windows bash)", url: bash.url, source: "scripts/bash-build.json" },
	];
	for (const arch of ["aarch64", "x86_64"]) {
		pins.push({
			label: `proot ${prootVersion} (${arch})`,
			url: `${prootPool}/proot_${prootVersion}_${arch}.deb`,
			source: "mobile/local-engine/runtime/build-runtime.sh",
		});
		pins.push({
			label: `libtalloc ${tallocVersion} (${arch})`,
			url: `${termuxPool}/libt/libtalloc/libtalloc_${tallocVersion}_${arch}.deb`,
			source: "mobile/local-engine/runtime/build-runtime.sh",
		});
		pins.push({
			label: `libandroid-shmem ${shmemVersion} (${arch})`,
			url: `${termuxPool}/liba/libandroid-shmem/libandroid-shmem_${shmemVersion}_${arch}.deb`,
			source: "mobile/local-engine/runtime/build-runtime.sh",
		});
	}
	// Node 侧脚本自己会核 SHASUMS256；这里只确认「这个版本在镜像上还在」。
	pins.push({
		label: `node ${nodeVersion} (mirror SHASUMS)`,
		url: `${nodeMirror}/v${nodeVersion}/SHASUMS256.txt`,
		source: "mobile/local-engine/runtime/build-runtime.sh",
	});
	pins.push({
		label: `node ${nodeVersion} (linux-arm64 tarball)`,
		url: `${nodeMirror}/v${nodeVersion}/node-v${nodeVersion}-linux-arm64.tar.xz`,
		source: "mobile/local-engine/runtime/build-runtime.sh",
	});
	return pins;
}

async function probe(url) {
	const head = await fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(60_000) });
	if (head.ok) return { ok: true, status: head.status };
	if (head.status !== 403 && head.status !== 405) return { ok: false, status: head.status };
	// 有些 CDN 不给 HEAD：退回只取 1 字节的 GET。
	const get = await fetch(url, {
		method: "GET",
		headers: { Range: "bytes=0-0" },
		redirect: "follow",
		signal: AbortSignal.timeout(60_000),
	});
	return { ok: get.ok || get.status === 206, status: get.status };
}

const pins = collectPins();
let failed = 0;
for (const pin of pins) {
	let result;
	try {
		result = await probe(pin.url);
	} catch (error) {
		result = { ok: false, status: error instanceof Error ? error.message : String(error) };
	}
	if (result.ok) {
		console.log(`✓ ${pin.label}`);
	} else {
		failed++;
		console.error(`✗ ${pin.label} —— ${result.status}\n    ${pin.url}\n    来源：${pin.source}`);
	}
}

if (failed > 0) {
	console.error(
		`\n${failed}/${pins.length} 条发版 pin 已失效：上游清理了旧版本，发版会在构建/出包那一步炸。` +
			`\n按提示改单源里的版本号，并核对新的 sha256（ffmpeg / busybox 的 json 里带 sha256；Termux 的 deb 由 release 自带的 checksums 提供）。`,
	);
	process.exit(1);
}
console.log(`\n全部 ${pins.length} 条发版 pin 在线。`);

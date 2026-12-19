import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR = join(ROOT, "plugins", "run-trace", "client", "vendor");
mkdirSync(VENDOR, { recursive: true });

const { version } = JSON.parse(readFileSync(join(ROOT, "node_modules", "vis-timeline", "package.json"), "utf8"));
const SRC_JS = join(ROOT, "node_modules", "vis-timeline", "standalone", "esm", "vis-timeline-graph2d.min.mjs");
const SRC_CSS = join(ROOT, "node_modules", "vis-timeline", "styles", "vis-timeline-graph2d.min.css");

// vendor 是签入仓库的产物：写完必须过 prettier，否则构建后的树会让 format:check 变红。
async function writeFormatted(path, content) {
	const config = (await resolveConfig(path)) ?? {};
	writeFileSync(path, await format(content, { ...config, filepath: path }));
}

await writeFormatted(
	join(VENDOR, "vis-timeline.bundle.mjs"),
	`/** vis-timeline v${version} standalone (min) — run-trace vendor, offline-first. See scripts/build-runtrace-vendor.mjs. */\n${readFileSync(SRC_JS, "utf8")}`,
);
await writeFormatted(join(VENDOR, "vis-timeline.css"), readFileSync(SRC_CSS, "utf8"));
console.log(`✓ run-trace vendor ← vis-timeline v${version} (prettier-formatted)`);

export interface ExtensionIdentityLike {
	sourceInfo?: { origin?: string; source?: string; path?: string };
	path: string;
	hidden?: boolean;
}

export function extensionKey(e: ExtensionIdentityLike): string {
	const src = e.sourceInfo;
	if (src?.origin === "package" && src.source) return src.source;
	return src?.path ?? e.path;
}

export function extensionKeyCandidates(e: ExtensionIdentityLike): string[] {
	const keys = new Set<string>([extensionKey(e)]);
	const norm = e.path.replace(/\\/g, "/");
	const marker = "/node_modules/";
	const idx = norm.lastIndexOf(marker);
	if (idx !== -1) {
		const segs = norm.slice(idx + marker.length).split("/");
		const name = segs[0]?.startsWith("@") && segs[1] ? `${segs[0]}/${segs[1]}` : segs[0];
		if (name) keys.add(`npm:${name}`);
	}
	return [...keys];
}

export function isInternalExtension(e: { path: string; hidden?: boolean }): boolean {
	return Boolean(e.hidden) || e.path.startsWith("<inline:") || e.path.startsWith("<builtin:");
}

export function isExtensionDisabled(e: ExtensionIdentityLike, disabled: readonly string[]): boolean {
	if (isInternalExtension(e)) return false;
	if (disabled.length === 0) return false;
	const keys = extensionKeyCandidates(e);
	return disabled.some((d) => keys.includes(d));
}

export function isExtensionEnabled(e: ExtensionIdentityLike, enabled: readonly string[]): boolean {
	if (isInternalExtension(e)) return true;
	if (enabled.length === 0) return true;
	const keys = extensionKeyCandidates(e);
	return enabled.some((d) => keys.includes(d));
}

/** 插件激活效果栈：可回滚副作用的登记、移除与整体释放；不依赖其它插件模块。 */
export interface PluginEffect {
	label: string;
	dispose: () => void;
}
export class PluginEffectStack {
	private readonly items: PluginEffect[] = [];
	private released = false;
	constructor(
		readonly pluginId: string,
		private readonly diag?: (msg: string) => void,
	) {}
	add(label: string, dispose: () => void): () => void {
		const item: PluginEffect = { label, dispose };
		if (this.released) {
			try {
				dispose();
			} catch (err) {
				this.report(label, err);
			}
			return () => {};
		}
		this.items.push(item);
		return () => this.remove(item);
	}
	get isReleased(): boolean {
		return this.released;
	}
	get size(): number {
		return this.items.length;
	}
	labels(): string[] {
		return this.items.map((i) => i.label);
	}
	private remove(item: PluginEffect): void {
		const i = this.items.indexOf(item);
		if (i < 0) return;
		this.items.splice(i, 1);
		try {
			item.dispose();
		} catch (err) {
			this.report(item.label, err);
		}
	}
	release(): string[] {
		if (this.released) return [];
		this.released = true;
		const failed: string[] = [];
		while (this.items.length > 0) {
			const item = this.items.pop()!;
			try {
				item.dispose();
			} catch (err) {
				failed.push(item.label);
				this.report(item.label, err);
			}
		}
		return failed;
	}
	private report(label: string, err: unknown): void {
		console.warn(`[plugin:${this.pluginId}] effect "${label}" cleanup failed:`, err);
		this.diag?.(`effect "${label}" cleanup failed: ${(err as Error)?.message ?? String(err)}`);
	}
}

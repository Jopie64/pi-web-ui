/**
 * 文件条目 / SCM / PPTX 预览的跨端协议类型。
 * 从 protocol.ts 按域拆出；protocol.ts 继续作为统一出口。
 */

export interface FileSearchResult {
	path: string;
	name: string;
	type: "file" | "dir";
}
export interface FileEntry {
	name: string;
	path: string;
	type: "file" | "dir";
	kind?: "image" | "video" | "audio" | "pdf" | "text" | "none";
}

export interface PptxSlideImagePayload {
	media: string;
	name?: string;
	descr?: string;
}

export interface PptxSlidePayload {
	index: number;
	title: string;
	subtitle?: string;
	paragraphs: string[];
	tables?: string[][][];
	images?: PptxSlideImagePayload[];
	notes?: string;
	bg?: string;
}

export interface ScmFileEntry {
	path: string;
	x: string;
	y: string;
}

export interface ScmBranchEntry {
	name: string;
	current: boolean;
	remote?: string | boolean;
}

export interface ScmCommitEntry {
	hash: string;
	shortHash: string;
	author: string;
	date: string;
	subject: string;
	decorations: string;
	graph: string;
}

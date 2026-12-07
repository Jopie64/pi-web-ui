import { describe, it, expect } from "vitest";
import {
	isLoopbackAccess,
	isExternalOrProtocolLink,
	normalizeTargetFilePath,
	parseTargetFileLink,
	isHtmlDocumentPath,
	resolveWorkspaceFileUrl,
} from "../../web/src/workspace-file-url";

describe("workspace-file-url", () => {
	describe("isLoopbackAccess", () => {
		it("detects loopback hosts", () => {
			expect(isLoopbackAccess("localhost")).toBe(true);
			expect(isLoopbackAccess("127.0.0.1")).toBe(true);
			expect(isLoopbackAccess("127.1.2.3")).toBe(true);
			expect(isLoopbackAccess("::1")).toBe(true);
			expect(isLoopbackAccess("[::1]")).toBe(true);
			expect(isLoopbackAccess("foo.localhost")).toBe(true);
		});

		it("detects remote hosts", () => {
			expect(isLoopbackAccess("192.168.1.100")).toBe(false);
			expect(isLoopbackAccess("10.0.0.2")).toBe(false);
			expect(isLoopbackAccess("ai.example.com")).toBe(false);
		});
	});

	describe("isExternalOrProtocolLink", () => {
		it("identifies external and protocol links", () => {
			expect(isExternalOrProtocolLink("https://github.com")).toBe(true);
			expect(isExternalOrProtocolLink("http://example.com/foo")).toBe(true);
			expect(isExternalOrProtocolLink("mailto:test@example.com")).toBe(true);
			expect(isExternalOrProtocolLink("tel:123456")).toBe(true);
			expect(isExternalOrProtocolLink("#section")).toBe(true);
			expect(isExternalOrProtocolLink("pi-file://test.txt")).toBe(true);
		});

		it("identifies relative or local file paths", () => {
			expect(isExternalOrProtocolLink("./foo.html")).toBe(false);
			expect(isExternalOrProtocolLink("docs/readme.md")).toBe(false);
			expect(isExternalOrProtocolLink("/var/log/app.log")).toBe(false);
			expect(isExternalOrProtocolLink("C:\\Users\\admin\\file.txt")).toBe(false);
			expect(isExternalOrProtocolLink("file:///C:/test.png")).toBe(false);
		});
	});

	describe("normalizeTargetFilePath", () => {
		it("cleans file:// protocols and Windows backslashes", () => {
			expect(normalizeTargetFilePath("file:///C:/path/to/file.txt")).toBe("C:/path/to/file.txt");
			expect(normalizeTargetFilePath("file:///D:\\data\\report.pdf")).toBe("D:/data/report.pdf");
			expect(normalizeTargetFilePath("sub\\dir\\image.png")).toBe("sub/dir/image.png");
		});

		it("strips workspace root if absolute path is inside current cwd", () => {
			const cwd = "E:/pi-web-ui";
			expect(normalizeTargetFilePath("E:/pi-web-ui/dist/report.html", cwd)).toBe("dist/report.html");
			expect(normalizeTargetFilePath("E:\\pi-web-ui\\web\\src\\index.ts", cwd)).toBe("web/src/index.ts");
		});

		it("strips agy #L line anchors and colon line suffixes", () => {
			expect(normalizeTargetFilePath("file:///Volumes/P/project/pi-web-ui/CHANGELOG.md#L11-L29")).toBe(
				"/Volumes/P/project/pi-web-ui/CHANGELOG.md",
			);
			expect(
				normalizeTargetFilePath(
					"file:///Volumes/P/project/pi-web-ui/CHANGELOG.md#L11-L29",
					"/Volumes/P/project/pi-web-ui",
				),
			).toBe("CHANGELOG.md");
			expect(normalizeTargetFilePath("CHANGELOG.md#L11")).toBe("CHANGELOG.md");
			expect(normalizeTargetFilePath("server/index.ts:42:10")).toBe("server/index.ts");
		});
	});

	describe("parseTargetFileLink", () => {
		it("parses #L line and range anchors including column suffixes", () => {
			expect(
				parseTargetFileLink("file:///Volumes/P/project/pi-web-ui/CHANGELOG.md#L11-L29", "/Volumes/P/project/pi-web-ui"),
			).toEqual({ path: "CHANGELOG.md", lineStart: 11, lineEnd: 29 });
			expect(parseTargetFileLink("src/app.ts#L42")).toEqual({ path: "src/app.ts", lineStart: 42, lineEnd: 42 });
			expect(parseTargetFileLink("src/app.ts#L29-L11")).toEqual({ path: "src/app.ts", lineStart: 11, lineEnd: 29 });
			expect(parseTargetFileLink("src/app.ts#L5C3-L12C8")).toEqual({ path: "src/app.ts", lineStart: 5, lineEnd: 12 });
			expect(parseTargetFileLink("src/app.ts#l7-15")).toEqual({ path: "src/app.ts", lineStart: 7, lineEnd: 15 });
		});

		it("parses colon line suffixes", () => {
			expect(parseTargetFileLink("/E:/pi-web-ui/server/index.ts:42")).toEqual({
				path: "E:/pi-web-ui/server/index.ts",
				lineStart: 42,
				lineEnd: 42,
			});
			expect(parseTargetFileLink("server/index.ts:42:10")).toEqual({
				path: "server/index.ts",
				lineStart: 42,
				lineEnd: 42,
			});
			expect(parseTargetFileLink("server/index.ts:10-20")).toEqual({
				path: "server/index.ts",
				lineStart: 10,
				lineEnd: 20,
			});
		});
	});

	describe("isHtmlDocumentPath", () => {
		it("detects html documents", () => {
			expect(isHtmlDocumentPath("report.html")).toBe(true);
			expect(isHtmlDocumentPath("dist/index.htm?foo=1")).toBe(true);
			expect(isHtmlDocumentPath("preview.xhtml#bar")).toBe(true);
			expect(isHtmlDocumentPath("report.pdf")).toBe(false);
			expect(isHtmlDocumentPath("image.png")).toBe(false);
		});
	});

	describe("resolveWorkspaceFileUrl", () => {
		it("routes html files to /api/preview with sandbox", () => {
			const url = resolveWorkspaceFileUrl("sub/index.html");
			expect(url).toContain("/api/preview/sub/index.html");
			expect(url).toContain("allowJs=1");
		});

		it("routes normal files to /api/file", () => {
			const url = resolveWorkspaceFileUrl("sub/data.csv");
			expect(url).toContain("/api/file?");
			expect(url).toContain("path=sub%2Fdata.csv");
		});
	});
});

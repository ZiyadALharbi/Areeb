import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildPromptMessage,
	isFileAttachment,
	parseFileMentions,
} from "../../src/coding/file-mentions.ts";

async function tempDirectory(): Promise<string> {
	return mkdtemp(join(tmpdir(), "areeb-mentions-"));
}

const PNG_HEADER = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
]);

describe("parseFileMentions", () => {
	test("finds bare and quoted mentions at token starts only", () => {
		expect(
			parseFileMentions(
				'@a.ts look at @src/b.ts and @"docs/my notes.md", not me@example.com',
			),
		).toEqual(["a.ts", "src/b.ts", "docs/my notes.md"]);
	});
});

describe("buildPromptMessage", () => {
	test("keeps the prompt as the only part when no mention resolves", async () => {
		const cwd = await tempDirectory();
		await mkdir(join(cwd, "src"));
		const message = buildPromptMessage(
			"ping @someone about @src and @missing.ts",
			"ping @someone about @src and @missing.ts",
			cwd,
		);
		expect(message.role).toBe("user");
		expect(message.content).toEqual([
			{ type: "text", text: "ping @someone about @src and @missing.ts" },
		]);
	});

	test("attaches text files once, after the prompt, in mention order", async () => {
		const cwd = await tempDirectory();
		await mkdir(join(cwd, "docs"));
		await writeFile(join(cwd, "a.ts"), "export const a = 1;\n");
		await writeFile(join(cwd, "docs", "my notes.md"), "no newline");
		const input = 'Explain @a.ts, then @"docs/my notes.md" and @a.ts again.';
		const message = buildPromptMessage("expanded", input, cwd);
		expect(message.content).toEqual([
			{ type: "text", text: "expanded" },
			{
				type: "text",
				text: '<file path="a.ts">\nexport const a = 1;\n</file>',
			},
			{
				type: "text",
				text: '<file path="docs/my notes.md">\nno newline\n</file>',
			},
		]);
		expect(message.content.map(isFileAttachment)).toEqual([false, true, true]);
	});

	test("attaches images and skips binary files", async () => {
		const cwd = await tempDirectory();
		await writeFile(join(cwd, "shot.png"), PNG_HEADER);
		await writeFile(join(cwd, "blob.bin"), new Uint8Array([0xff, 0xfe, 0x00]));
		const message = buildPromptMessage("see", "@shot.png @blob.bin", cwd);
		expect(message.content).toEqual([
			{ type: "text", text: "see" },
			{ type: "text", text: '<file path="shot.png" type="image/png" />' },
			{
				type: "image",
				data: Buffer.from(PNG_HEADER).toString("base64"),
				mimeType: "image/png",
			},
		]);
	});

	test("truncates large text files with a read hint", async () => {
		const cwd = await tempDirectory();
		const lines = Array.from({ length: 2_500 }, (_, index) => `line ${index}`);
		await writeFile(join(cwd, "big.log"), `${lines.join("\n")}\n`);
		const message = buildPromptMessage("x", "@big.log", cwd);
		const attachment = message.content[1];
		expect(attachment?.type).toBe("text");
		const text = attachment?.type === "text" ? attachment.text : "";
		expect(text).toContain("line 1999\n");
		expect(text).not.toContain("line 2000\n");
		expect(text).toEndWith(
			"[Truncated to 2000 of 2500 lines. Use the read tool to see the rest.]\n</file>",
		);
	});
});

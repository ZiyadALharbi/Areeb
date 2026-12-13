import { readFileSync, statSync } from "node:fs";
import type { UserContent, UserMessage } from "../ai/types.ts";
import { resolveToCwd } from "./tools/path-utils.ts";
import { detectImageMimeType } from "./tools/read.ts";
import { truncateHead } from "./tools/truncate.ts";

/** Files above this size stay as plain mentions; the agent can still read them. */
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const ATTACHMENT_PREFIX = "<file path=";
const MENTION_PATTERN = /(?<=^|\s)@(?:"([^"\n]+)"|(\S+))/g;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}'"`]+$/;

/** Return the paths of `@path` and `@"path with spaces"` mentions in order. */
export function parseFileMentions(input: string): string[] {
	return [...input.matchAll(MENTION_PATTERN)].map(
		(match) => match[1] ?? (match[2] as string),
	);
}

/** True for the content parts that carry an attached file, not typed text. */
export function isFileAttachment(content: UserContent): boolean {
	return content.type === "text" && content.text.startsWith(ATTACHMENT_PREFIX);
}

/**
 * Build the user message for prompt `text`, attaching the files mentioned in
 * the typed `input`. Mentions that are not readable files (emails, handles,
 * directories, binaries) stay as plain text.
 */
export function buildPromptMessage(
	text: string,
	input: string,
	cwd: string,
): UserMessage {
	const attached = new Set<string>();
	const attachments: UserContent[] = [];
	for (const mention of parseFileMentions(input)) {
		for (const path of new Set([
			mention,
			mention.replace(TRAILING_PUNCTUATION, ""),
		])) {
			const absolutePath = resolveToCwd(path, cwd);
			if (attached.has(absolutePath)) {
				break;
			}
			const parts = readAttachment(path, absolutePath);
			if (parts !== undefined) {
				attached.add(absolutePath);
				attachments.push(...parts);
				break;
			}
		}
	}
	return {
		role: "user",
		content: [{ type: "text", text }, ...attachments],
		timestamp: Date.now(),
	};
}

function readAttachment(
	path: string,
	absolutePath: string,
): UserContent[] | undefined {
	let bytes: Uint8Array;
	try {
		const stats = statSync(absolutePath);
		if (!stats.isFile() || stats.size > MAX_ATTACHMENT_BYTES) {
			return undefined;
		}
		bytes = readFileSync(absolutePath);
	} catch {
		return undefined;
	}

	const pathAttribute = `"${escapeXml(path)}"`;
	const mimeType = detectImageMimeType(bytes);
	if (mimeType !== undefined) {
		return [
			{
				type: "text",
				text: `${ATTACHMENT_PREFIX}${pathAttribute} type="${mimeType}" />`,
			},
			{ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType },
		];
	}

	let content: string;
	try {
		content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return undefined;
	}
	const truncation = truncateHead(content);
	const body = truncation.truncated
		? `${truncation.content}\n\n[Truncated to ${truncation.outputLines} of ${truncation.totalLines} lines. Use the read tool to see the rest.]`
		: truncation.content;
	const separator = body.endsWith("\n") || body.length === 0 ? "" : "\n";
	return [
		{
			type: "text",
			text: `${ATTACHMENT_PREFIX}${pathAttribute}>\n${body}${separator}</file>`,
		},
	];
}

function escapeXml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll("'", "&apos;");
}

import { isAbsolute, normalize, relative, resolve, sep } from "node:path";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type {
	AgentEndReason,
	AgentEvent,
	AgentMessage,
} from "../../agent/types.ts";
import type {
	AssistantMessage,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "../../ai/types.ts";
import { isFileAttachment } from "../file-mentions.ts";
import type {
	ChatItem,
	StreamingAssistantBlock,
	TuiEditDetails,
	TuiState,
} from "./state.ts";
import { parseTestSummary } from "./test-summary.ts";

const TOOL_PREVIEW_MAX_BYTES = 4 * 1024;
const TOOL_PREVIEW_MAX_LINES = 16;

/** Projects transport-neutral agent events into display-only TUI state. */
export class TuiEventAdapter {
	private readonly projectedMessages = new Set<object>();

	constructor(readonly state: TuiState) {}

	restore(messages: readonly AgentMessage[]): boolean {
		let changed =
			this.state.items.length > 0 ||
			this.state.assistantBuffer !== undefined ||
			this.state.assistantBlocks !== undefined ||
			this.state.lastUsage !== undefined ||
			this.state.terminalReason !== undefined ||
			this.state.running;
		this.state.items.length = 0;
		delete this.state.assistantBuffer;
		delete this.state.assistantBlocks;
		delete this.state.lastUsage;
		delete this.state.terminalReason;
		this.state.running = false;
		this.projectedMessages.clear();

		for (const message of messages) {
			changed = this.projectMessage(message) || changed;
		}
		return changed;
	}

	apply(event: AgentEvent): boolean {
		switch (event.type) {
			case "agent_start": {
				const changed =
					!this.state.running || this.state.terminalReason !== undefined;
				this.state.running = true;
				delete this.state.terminalReason;
				return changed;
			}
			case "message_start":
			case "request_context":
			case "turn_start":
			case "turn_end":
			case "tool_execution_update":
				return false;
			case "message_update": {
				if (!isAssistantMessage(event.message)) {
					return false;
				}
				if (
					event.assistantMessageEvent.type !== "text_delta" &&
					event.assistantMessageEvent.type !== "thinking_delta"
				) {
					return false;
				}
				const blocks = visibleAssistantBlocks(event.message);
				if (assistantBlocksEqual(this.state.assistantBlocks, blocks)) {
					return false;
				}
				this.state.assistantBlocks = blocks;
				const text = blocks
					.filter((block) => block.role === "assistant")
					.map((block) => block.text)
					.join("");
				if (text.length === 0) {
					delete this.state.assistantBuffer;
				} else {
					this.state.assistantBuffer = text;
				}
				return true;
			}
			case "message_end":
				return this.projectMessage(event.message);
			case "tool_execution_start": {
				const flushed = this.flushAssistantBuffer();
				return (
					this.upsertTool(
						event.toolCall.id,
						event.toolCall.name,
						undefined,
						event.toolCall.arguments,
					) || flushed
				);
			}
			case "tool_execution_end":
				return this.upsertTool(
					event.toolCall.id,
					event.toolCall.name,
					event.result,
					event.toolCall.arguments,
				);
			case "agent_end":
				return this.applyTerminalEvent(event.reason, event.messages);
		}
	}

	private projectMessage(message: AgentMessage): boolean {
		if (typeof message !== "object" || message === null) {
			return false;
		}
		if (this.projectedMessages.has(message)) {
			return false;
		}

		let changed = false;
		if (isUserMessage(message)) {
			const text = visibleUserText(message);
			if (text.trim().length > 0) {
				this.state.items.push({ role: "user", text });
				changed = true;
			}
		} else if (isAssistantMessage(message)) {
			changed = this.updateUsage(message.usage);
			changed = this.finalizeAssistantMessage(message) || changed;
		} else if (isToolResultMessage(message)) {
			changed = this.upsertTool(message.toolCallId, message.toolName, message);
		} else {
			return false;
		}

		this.projectedMessages.add(message);
		return changed;
	}

	private updateUsage(usage: Usage): boolean {
		if (usageEqual(this.state.lastUsage, usage)) {
			return false;
		}
		this.state.lastUsage = { ...usage };
		return true;
	}

	private finalizeAssistantMessage(message: AssistantMessage): boolean {
		const clearedBuffer =
			this.state.assistantBuffer !== undefined ||
			this.state.assistantBlocks !== undefined;
		delete this.state.assistantBuffer;
		delete this.state.assistantBlocks;

		let changed = clearedBuffer;
		let pending: StreamingAssistantBlock | undefined;
		const flushPending = (): void => {
			if (pending === undefined || pending.text.trim().length === 0) {
				pending = undefined;
				return;
			}
			this.state.items.push({ ...pending });
			changed = true;
			pending = undefined;
		};

		for (const content of message.content) {
			if (content.type === "tool_call") {
				flushPending();
				changed =
					this.upsertTool(
						content.id,
						content.name,
						undefined,
						content.arguments,
					) || changed;
				continue;
			}
			const role = content.type === "thinking" ? "thinking" : "assistant";
			const text =
				content.type === "thinking" ? content.thinking : content.text;
			if (text.trim().length === 0) {
				continue;
			}
			if (pending?.role === role) {
				pending = { role, text: pending.text + text };
			} else {
				flushPending();
				pending = { role, text };
			}
		}
		flushPending();
		return changed;
	}

	private flushAssistantBuffer(): boolean {
		const blocks = this.state.assistantBlocks;
		const text = this.state.assistantBuffer;
		delete this.state.assistantBuffer;
		delete this.state.assistantBlocks;
		if (blocks !== undefined) {
			for (const block of blocks) {
				if (block.text.trim().length > 0) {
					this.state.items.push({ ...block });
				}
			}
			return true;
		}
		if (text === undefined || text.trim().length === 0) {
			return text !== undefined;
		}
		this.state.items.push({ role: "assistant", text });
		return true;
	}

	private upsertTool(
		toolCallId: string,
		toolName: string,
		result?: ToolResultMessage,
		args?: Record<string, unknown>,
	): boolean {
		const index = this.state.items.findIndex(
			(item) => item.role === "tool" && item.toolCallId === toolCallId,
		);
		const existing = index === -1 ? undefined : this.state.items[index];
		const preview =
			result === undefined ? undefined : toolResultPreview(result);
		const edit =
			result === undefined ? undefined : editDetails(result, this.state.cwd);
		const tests =
			result?.toolName === "bash"
				? parseTestSummary(stripTerminalSequences(resultText(result)))
				: undefined;
		const target =
			args === undefined ? undefined : toolTarget(args, this.state.cwd);
		const item: ChatItem = {
			...(existing?.role === "tool" ? existing : {}),
			role: "tool",
			text: toolName,
			toolName,
			toolCallId,
			...(target === undefined ? {} : { target }),
			...(result === undefined
				? {}
				: {
						...(preview === undefined ? {} : { preview }),
						...(edit === undefined ? {} : { edit }),
						...(tests === undefined ? {} : { tests }),
						isError: result.isError,
					}),
		};
		if (index === -1) {
			this.state.items.push(item);
			return true;
		}

		if (existing?.role === "tool" && toolItemsEqual(existing, item)) {
			return false;
		}
		this.state.items[index] = item;
		return true;
	}

	private applyTerminalEvent(
		reason: AgentEndReason,
		messages: readonly AgentMessage[],
	): boolean {
		if (this.state.terminalReason === reason) {
			return false;
		}
		this.state.terminalReason = reason;
		switch (reason) {
			case "completed":
				return true;
			case "aborted":
				this.state.items.push({ role: "status", text: "Interrupted" });
				return true;
			case "provider_error":
				this.state.items.push({
					role: "error",
					text:
						findFinalAssistantMessage(messages)?.errorMessage ??
						"Provider request failed",
				});
				return true;
			case "max_turns":
				this.state.items.push({
					role: "error",
					text: "Agent stopped after reaching its turn limit",
				});
				return true;
		}
	}
}

function toolResultPreview(message: ToolResultMessage): string | undefined {
	const text = resultText(message);
	if (text.length === 0) {
		return undefined;
	}
	return boundToolText(stripTerminalSequences(text));
}

function resultText(message: ToolResultMessage): string {
	return message.content
		.flatMap((content) => (content.type === "text" ? [content.text] : []))
		.join("\n");
}

function toolTarget(
	args: Record<string, unknown>,
	cwd: string,
): string | undefined {
	if (typeof args.path === "string" && args.path.trim().length > 0) {
		return normalizeEditPath(args.path, cwd);
	}
	if (typeof args.command === "string") {
		const command = stripTerminalSequences(args.command).trim().split("\n")[0];
		return command
			? takeUtf8Prefix(command, TOOL_PREVIEW_MAX_BYTES)
			: undefined;
	}
	return undefined;
}

function editDetails(
	message: ToolResultMessage,
	cwd: string,
): TuiEditDetails | undefined {
	if (
		message.toolName !== "edit" ||
		typeof message.details !== "object" ||
		message.details === null ||
		Array.isArray(message.details) ||
		!("path" in message.details) ||
		typeof message.details.path !== "string" ||
		message.details.path.trim().length === 0 ||
		!("diff" in message.details) ||
		typeof message.details.diff !== "string" ||
		!("patch" in message.details) ||
		typeof message.details.patch !== "string" ||
		message.details.patch.trim().length === 0
	) {
		return undefined;
	}
	const firstChangedLine =
		"firstChangedLine" in message.details &&
		typeof message.details.firstChangedLine === "number" &&
		Number.isSafeInteger(message.details.firstChangedLine) &&
		message.details.firstChangedLine > 0
			? message.details.firstChangedLine
			: undefined;
	return {
		path: normalizeEditPath(message.details.path, cwd),
		diff: boundToolText(stripTerminalSequences(message.details.diff)),
		patch: boundToolText(stripTerminalSequences(message.details.patch)),
		...(firstChangedLine === undefined ? {} : { firstChangedLine }),
	};
}

function normalizeEditPath(filePath: string, cwd: string): string {
	const cleanPath = stripTerminalSequences(filePath).replace(/\p{Cc}/gu, "�");
	const absoluteCwd = resolve(cwd);
	const absolutePath = isAbsolute(cleanPath)
		? normalize(cleanPath)
		: resolve(absoluteCwd, cleanPath);
	const projectPath = relative(absoluteCwd, absolutePath);
	const displayPath =
		projectPath !== "" &&
		projectPath !== ".." &&
		!projectPath.startsWith(`..${sep}`) &&
		!isAbsolute(projectPath)
			? projectPath
			: absolutePath;
	return takeUtf8Prefix(
		displayPath.replaceAll("\\", "/"),
		TOOL_PREVIEW_MAX_BYTES,
	);
}

function usageEqual(left: Usage | undefined, right: Usage): boolean {
	return (
		left?.inputTokens === right.inputTokens &&
		left.outputTokens === right.outputTokens &&
		left.cacheReadTokens === right.cacheReadTokens &&
		left.cacheWriteTokens === right.cacheWriteTokens &&
		left.totalTokens === right.totalTokens
	);
}

function boundToolText(text: string): string {
	const normalized = text.replace(/\r\n|\r/g, "\n");
	const byteBounded = boundUtf8(normalized, TOOL_PREVIEW_MAX_BYTES);
	const lines = byteBounded.split("\n");
	if (lines.length <= TOOL_PREVIEW_MAX_LINES) {
		return byteBounded;
	}

	const headCount = Math.ceil((TOOL_PREVIEW_MAX_LINES - 1) / 2);
	const tailCount = TOOL_PREVIEW_MAX_LINES - headCount - 1;
	return [
		...lines.slice(0, headCount),
		`… ${lines.length - headCount - tailCount} lines omitted …`,
		...lines.slice(-tailCount),
	].join("\n");
}

function boundUtf8(text: string, maxBytes: number): string {
	const encoder = new TextEncoder();
	if (encoder.encode(text).byteLength <= maxBytes) {
		return text;
	}

	const marker = "\n… output omitted …\n";
	const contentBudget = maxBytes - encoder.encode(marker).byteLength;
	const prefixBudget = Math.ceil(contentBudget / 2);
	return `${takeUtf8Prefix(text, prefixBudget)}${marker}${takeUtf8Suffix(
		text,
		contentBudget - prefixBudget,
	)}`;
}

function takeUtf8Prefix(text: string, maxBytes: number): string {
	const encoder = new TextEncoder();
	let bytes = 0;
	let result = "";
	for (const character of text) {
		const size = encoder.encode(character).byteLength;
		if (bytes + size > maxBytes) {
			break;
		}
		result += character;
		bytes += size;
	}
	return result;
}

function takeUtf8Suffix(text: string, maxBytes: number): string {
	const encoder = new TextEncoder();
	let bytes = 0;
	const result: string[] = [];
	for (const character of Array.from(text).reverse()) {
		const size = encoder.encode(character).byteLength;
		if (bytes + size > maxBytes) {
			break;
		}
		result.push(character);
		bytes += size;
	}
	return result.reverse().join("");
}

function toolItemsEqual(
	left: Extract<ChatItem, { readonly role: "tool" }>,
	right: Extract<ChatItem, { readonly role: "tool" }>,
): boolean {
	return (
		left.text === right.text &&
		left.toolName === right.toolName &&
		left.toolCallId === right.toolCallId &&
		left.target === right.target &&
		left.preview === right.preview &&
		editDetailsEqual(left.edit, right.edit) &&
		left.tests?.passed === right.tests?.passed &&
		left.tests?.failed === right.tests?.failed &&
		left.isError === right.isError
	);
}

function editDetailsEqual(
	left: TuiEditDetails | undefined,
	right: TuiEditDetails | undefined,
): boolean {
	return (
		left?.path === right?.path &&
		left?.diff === right?.diff &&
		left?.patch === right?.patch &&
		left?.firstChangedLine === right?.firstChangedLine
	);
}

function visibleUserText(message: UserMessage): string {
	// The first part is always the typed prompt, even if it looks like an attachment.
	const attachmentStart = message.content.findIndex(
		(content, index) => index > 0 && isFileAttachment(content),
	);
	return (
		attachmentStart === -1
			? message.content
			: message.content.slice(0, attachmentStart)
	)
		.map((content) => (content.type === "text" ? content.text : "[image]"))
		.join("");
}

function visibleAssistantBlocks(
	message: AssistantMessage,
): readonly StreamingAssistantBlock[] {
	const blocks: StreamingAssistantBlock[] = [];
	let blockedByTool = false;
	for (const content of message.content) {
		if (content.type === "tool_call") {
			blockedByTool = true;
			continue;
		}
		const role = content.type === "thinking" ? "thinking" : "assistant";
		const text = content.type === "thinking" ? content.thinking : content.text;
		if (text.trim().length === 0) {
			continue;
		}
		const previous = blocks.at(-1);
		if (!blockedByTool && previous?.role === role) {
			blocks[blocks.length - 1] = { role, text: previous.text + text };
		} else {
			blocks.push({ role, text });
		}
		blockedByTool = false;
	}
	return blocks;
}

function assistantBlocksEqual(
	left: readonly StreamingAssistantBlock[] | undefined,
	right: readonly StreamingAssistantBlock[],
): boolean {
	return (
		left !== undefined &&
		left.length === right.length &&
		left.every(
			(block, index) =>
				block.role === right[index]?.role && block.text === right[index]?.text,
		)
	);
}

function findFinalAssistantMessage(
	messages: readonly AgentMessage[],
): AssistantMessage | undefined {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message !== undefined && isAssistantMessage(message)) {
			return message;
		}
	}
	return undefined;
}

function isUserMessage(message: AgentMessage): message is UserMessage {
	return messageRole(message) === "user";
}

function isAssistantMessage(
	message: AgentMessage,
): message is AssistantMessage {
	return messageRole(message) === "assistant";
}

function isToolResultMessage(
	message: AgentMessage,
): message is ToolResultMessage {
	return messageRole(message) === "tool_result";
}

function messageRole(message: AgentMessage): string | undefined {
	if (typeof message !== "object" || message === null || !("role" in message)) {
		return undefined;
	}
	return typeof message.role === "string" ? message.role : undefined;
}

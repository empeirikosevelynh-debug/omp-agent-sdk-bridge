import type { Context } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import { isSideRequestStart } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { isProtectedThinking } from "./convert.js";

// OMP side requests (/btw and the like) carry the whole main conversation followed by
// their own exchange. Most are one-shot, but a side request with a conversation key
// (/btw follow-ups) is continued: OMP sends the next question under the same session
// id and keeps provider state for it. Its mirror is kept between those turns so Claude
// Code resumes it and reads the cached conversation instead of writing it all again.
/** OMP's session id for a continued side conversation: `<session>:side:conversation:<key>`. */
export function isSideConversation(sessionKey: string): boolean {
	return sessionKey.includes(":side:conversation:");
}

/**
 * A working aside copies the main conversation mid-batch, so its last reply can hold calls without results. OMP's own
 * providers answer those with the words used here, so that Claude sees what is still running. Without a copy of the
 * session, signed thinking from `unsignedFrom` on was signed over another history and cannot be imported.
 */
export function sideSnapshot(messages: Context["messages"]) {
	const boundary = messages.findIndex(isSideRequestStart);
	const end = boundary < 0 ? messages.length : boundary;
	let last = end - 1;
	while (last >= 0 && messages[last].role !== "assistant") last--;
	const reply = messages[last];
	if (reply?.role !== "assistant") return { messages, unsignedFrom: end };
	const answered = new Set(messages.slice(last + 1, end).map(message => message.role === "toolResult" && message.toolCallId));
	const open = reply.content.filter(block => block.type === "toolCall").filter(call => !answered.has(call.id));
	if (!open.length) return { messages, unsignedFrom: end };
	let next = last + 1;
	while (messages[next]?.role === "toolResult") next++;
	const missing = open.map(call => ({
		role: "toolResult" as const, toolCallId: call.id, toolName: call.name, isError: true, timestamp: reply.timestamp,
		content: [{ type: "text" as const, text: "No result provided" }],
	}));
	return { messages: [...messages.slice(0, next), ...missing, ...messages.slice(next)], unsignedFrom: last };
}

/** For import only: history matching compares the signed replies OMP holds. */
export function withoutSignedThinking(messages: Context["messages"], from: number): Context["messages"] {
	return messages.map((message, i) => i < from || message.role !== "assistant" ? message
		: { ...message, content: message.content.filter(block => !isProtectedThinking(block)) });
}

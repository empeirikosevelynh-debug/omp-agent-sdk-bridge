import test from "node:test";
import assert from "node:assert/strict";
import { markSideRequestStart } from "@oh-my-pi/pi-ai/utils/block-symbols";

import { sideSnapshot, withoutSignedThinking } from "../src/side-conversation.ts";

const user = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
const thinking = { type: "thinking", thinking: "plan", thinkingSignature: "signed" };
const call = (id) => ({ type: "toolCall", id, name: "read", arguments: { path: id } });
const reply = (...content) => ({ role: "assistant", content, stopReason: "toolUse", timestamp: 2 });
const result = (toolCallId, text = `result of ${toolCallId}`, isError = false) =>
	({ role: "toolResult", toolCallId, toolName: "read", content: [{ type: "text", text }], isError, timestamp: 3 });
const question = () => {
	const reminder = { role: "developer", content: [{ type: "text", text: "side question" }], attribution: "agent", timestamp: 4 };
	markSideRequestStart(reminder);
	return [reminder, user("how far?")];
};
const shape = (messages) => messages.map((m) => m.role === "toolResult" ? [m.toolCallId, m.content[0].text, m.isError] : m.role);

test("calls that still run keep their place and get OMP's own words for a missing result", () => {
	const messages = [user("go"), reply(thinking, call("a"), call("b"), call("c")), result("b"), user("a steer"), ...question()];
	const snapshot = sideSnapshot(messages);
	assert.deepEqual(shape(snapshot.messages), [
		"user", "assistant", ["b", "result of b", false], ["a", "No result provided", true], ["c", "No result provided", true], "user", "developer", "user",
	]);
	assert.equal(snapshot.messages[1], messages[1], "the reply itself is unchanged");
	assert.equal(snapshot.unsignedFrom, 1);
	assert.equal(messages.length, 6, "OMP's own list is left alone");
});

test("a snapshot without open calls is passed on as it is", () => {
	for (const messages of [
		[user("go"), ...question()],
		[user("go"), reply(call("a")), result("a"), ...question()],
		[user("go"), reply(call("a")), result("a"), reply({ type: "text", text: "half a rep" }), ...question()],
		// The side conversation's own calls are answered by OMP.
		[user("go"), ...question(), reply(call("a"))],
	]) assert.equal(sideSnapshot(messages).messages, messages);
});

test("signed thinking is dropped from the given message on", () => {
	const messages = [reply(thinking, call("a")), result("a"), reply(thinking, call("b"))];
	assert.deepEqual(withoutSignedThinking(messages, 1), [messages[0], messages[1], reply(call("b"))]);
});

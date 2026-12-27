import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { appendToSession, extendCleanSession, requestEnd, sessionFileBytes, sessionPath } from "../src/session-extend.ts";
import { verifyWrittenSession } from "../src/session-verify.ts";
import { convertPiMessages } from "../src/convert.ts";

// A throwaway Claude config dir; sessionPath reads CLAUDE_CONFIG_DIR at call time.
const ccDir = mkdtempSync(join(tmpdir(), "ocb-cc-"));
process.env.CLAUDE_CONFIG_DIR = ccDir;
test.after(() => rmSync(ccDir, { recursive: true, force: true }));

const cwd = ccDir;
const sid = "11111111-2222-4333-8444-555555555555";
const base = { sessionId: sid, cwd, isSidechain: false, userType: "external", version: "2.1.308" };
// What CC writes for one exchange, including an attachment OMP's history doesn't have.
const ccRecords = [
	{ ...base, type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-11-06T10:00:00.000Z", message: { role: "user", content: "first question" } },
	{ ...base, type: "attachment", uuid: "a1", parentUuid: "u1", timestamp: "2026-11-06T10:00:00.001Z", attachment: { type: "date", content: "CC-ONLY ATTACHMENT" } },
	{ ...base, type: "assistant", uuid: "r1", parentUuid: "a1", timestamp: "2026-11-06T10:00:01.000Z", message: { role: "assistant", id: "msg_1", type: "message", model: "claude-haiku-5-5", content: [{ type: "text", text: "first answer" }], stop_reason: "end_turn" } },
];
const ccText = ccRecords.map((r) => JSON.stringify(r)).join("\n") + "\n";
const omp = (role, text) => ({ role, text });
const history = [omp("user", "first question"), omp("assistant", "first answer"), omp("user", "second question")];
const model = "claude-opus-5-6";
// Stand-in for the bridge's converter: one user record per OMP message.
const importTail = (session, msgs) => { for (const m of msgs) if (m.role === "user") session.addUserMessage(m.text); else session.addAssistantMessage([{ type: "text", text: m.text || "(empty)" }]); };

function writeCc(extra = "") {
	const path = sessionPath(sid, cwd);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, ccText + extra);
	return path;
}

test("after a completed query, CC's own records stay byte-for-byte and OMP's new messages follow", () => {
	const path = writeCc();
	const result = extendCleanSession({ sessionId: sid, cursor: 1, completed: true }, history, cwd, model, importTail);
	const text = readFileSync(path, "utf-8");
	assert.equal(result.sessionId, sid);
	assert.ok(text.startsWith(ccText), "CC's records are untouched");
	assert.ok(text.includes("second question"));
	assert.ok(!text.slice(ccText.length).includes("first answer"), "the final assistant CC already wrote is not added twice");
	const appended = JSON.parse(text.slice(ccText.length).split("\n")[0]);
	assert.equal(appended.parentUuid, "r1", "the new message chains from CC's last record");
	assert.equal(result.cleanBytes, sessionFileBytes(sid, cwd));
});

test("after an abort, the bytes measured at the turn's start are kept in a fresh session", () => {
	const oldPath = writeCc(JSON.stringify({ type: "user", sessionId: sid, uuid: "late", message: { role: "user", content: "[Request interrupted by user]" } }) + "\n");
	const state = { sessionId: sid, cursor: 2, cleanCursor: 2, cleanBytes: Buffer.byteLength(ccText), needsRebuild: true, forceRotate: true };
	const umask = process.platform === "win32" ? undefined : process.umask(0o022);
	const oldMode = statSync(oldPath).mode;
	let result;
	try {
		result = extendCleanSession(state, [...history, omp("assistant", "")], cwd, model, importTail);
	} finally {
		if (umask !== undefined) process.umask(umask);
	}
	assert.notEqual(result.sessionId, sid, "an orphan writer may still flush to the old id");
	const path = sessionPath(result.sessionId, cwd);
	if (umask !== undefined) {
		assert.equal(statSync(path).mode & 0o777, 0o600, "rotated mirrors are private even under umask 022");
		assert.equal(statSync(oldPath).mode, oldMode, "do not change the original transcript's permissions");
	}
	const text = readFileSync(path, "utf-8");
	assert.ok(text.includes("CC-ONLY ATTACHMENT"));
	assert.ok(text.includes("second question"));
	assert.ok(!text.includes("[Request interrupted by user]"), "records after the turn start are dropped");
	assert.ok(!text.includes(`"sessionId":"${sid}"`), "copied records carry the new id");
	assert.equal(result.keptRecords, ccRecords.length);
});

test("a failed query without rotation keeps the prefix under the same id", () => {
	writeCc("garbage line from a half-written record");
	const result = extendCleanSession({ sessionId: sid, cursor: 2, cleanCursor: 2, cleanBytes: Buffer.byteLength(ccText), needsRebuild: true }, history, cwd, model, importTail);
	assert.equal(result.sessionId, sid);
	assert.ok(!readFileSync(sessionPath(sid, cwd), "utf-8").includes("garbage"));
});

test("without a clean prefix (history rewritten) the caller rebuilds from OMP", () => {
	writeCc();
	assert.equal(extendCleanSession({ sessionId: sid, cursor: 2, needsRebuild: true }, history, cwd, model, importTail), undefined);
	assert.equal(extendCleanSession({ sessionId: sid, cursor: 2, cleanBytes: 0, needsRebuild: true }, history, cwd, model, importTail), undefined);
});

for (const forceRotate of [false, true]) {
	test(`recovery after ${forceRotate ? "abort" : "error"} replays from the snapshot cursor after tool results advance the live cursor`, () => {
		writeCc("incomplete record after the snapshot");
		const messages = [
			{ role: "user", content: "first question" },
			{ role: "assistant", content: [{ type: "text", text: "first answer" }] },
			{ role: "user", content: "current question" },
			{ role: "assistant", content: [{ type: "toolCall", id: "call:current", name: "read", arguments: { path: "current.txt" } }] },
			{ role: "toolResult", toolCallId: "call:current", content: [{ type: "text", text: "current tool result" }], isError: false },
			{ role: "assistant", content: [{ type: "text", text: "partial current answer" }] },
		];
		const result = extendCleanSession({
			sessionId: sid, cursor: 5, cleanCursor: 2, cleanBytes: Buffer.byteLength(ccText), needsRebuild: true, forceRotate,
		}, messages, cwd, model, (session, tail) => session.importMessages(convertPiMessages(tail).anthropicMessages));
		assert.equal(result.convertedMessages, 4);
		assert.equal(result.keptRecords, ccRecords.length);
		const records = readFileSync(sessionPath(result.sessionId, cwd), "utf-8").trim().split("\n").map(JSON.parse);
		assert.deepEqual(records.slice(ccRecords.length).map(({ message: { role, content } }) => ({ role, content })), [
			{ role: "user", content: "current question" },
			{ role: "assistant", content: [{ type: "tool_use", id: "call_current", name: "Read", input: { path: "current.txt" } }] },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "call_current", content: "current tool result" }] },
			{ role: "assistant", content: [{ type: "text", text: "partial current answer" }] },
		]);
	});
}

test("snapshot bytes without a valid associated cursor require a full rebuild", () => {
	const path = writeCc();
	for (const cleanCursor of [undefined, -1, 1.5, history.length + 1, NaN]) {
		assert.equal(extendCleanSession({
			sessionId: sid, cursor: 2, cleanCursor, cleanBytes: Buffer.byteLength(ccText), needsRebuild: true,
		}, history, cwd, model, importTail), undefined);
		assert.equal(readFileSync(path, "utf-8"), ccText);
	}
});

// A turn with two tools as CC writes it: a record per content block, and records of its own after a request's messages.
const answered = (uuid, parentUuid, id, content) => ({ ...base, type: "user", uuid, parentUuid, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] } });
const promptRecords = [
	{ ...base, type: "user", uuid: "u2", parentUuid: "r1", message: { role: "user", content: "current question" } },
	{ ...base, type: "attachment", uuid: "a2", parentUuid: "u2", attachment: { type: "date", content: "AFTER THE PROMPT" } },
];
const roundRecords = [
	{ ...base, type: "assistant", uuid: "t1", parentUuid: "a2", message: { role: "assistant", id: "msg_2", content: [{ type: "text", text: "reading both" }] } },
	{ ...base, type: "assistant", uuid: "t2", parentUuid: "t1", message: { role: "assistant", id: "msg_2", content: [{ type: "tool_use", id: "toolu_a", name: "Read", input: {} }] } },
	{ ...base, type: "assistant", uuid: "t3", parentUuid: "t2", message: { role: "assistant", id: "msg_2", content: [{ type: "tool_use", id: "toolu_b", name: "Read", input: {} }] } },
	answered("u3", "t2", "toolu_a", "CC's result a"),
	answered("u4", "t3", "toolu_b", "CC's result b"),
	{ ...base, type: "attachment", uuid: "a3", parentUuid: "u4", attachment: { type: "date", content: "AFTER THE RESULTS" } },
];
// What CC writes once the user stops the next reply.
const stoppedRecords = [
	{ ...base, type: "assistant", uuid: "t4", parentUuid: "a3", message: { role: "assistant", id: "msg_3", content: [{ type: "text", text: "half a rep" }] } },
	{ ...base, type: "user", uuid: "late", parentUuid: "t4", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } },
];
const jsonl = (records) => records.map((r) => `${JSON.stringify(r)}\n`).join("");
const call = (id) => ({ type: "toolCall", id, name: "read", arguments: {} });
const result = (toolCallId, text, isError = false) => ({ role: "toolResult", toolCallId, content: [{ type: "text", text }], isError });
const turn = [
	{ role: "user", content: "first question" },
	{ role: "assistant", content: [{ type: "text", text: "first answer" }] },
	{ role: "user", content: "current question" },
	{ role: "assistant", content: [{ type: "text", text: "reading both" }, call("toolu_a"), call("toolu_b")] },
	result("toolu_a", "OMP's result a"),
	result("toolu_b", "OMP's result b"),
];
const byRequest = { sessionId: sid, cursor: 6, cleanCursor: 2, cleanBytes: Buffer.byteLength(ccText), needsRebuild: true, forceRotate: true };

for (const [when, request, kept, more] of [
	["while the reply to the results is written", { uuid: "u4", cursor: 6 }, [...promptRecords, ...roundRecords], [{ role: "assistant", content: [{ type: "text", text: "half a rep" }] }]],
	["at a tool round", { uuid: "u2", cursor: 3 }, promptRecords, []],
]) {
	test(`after an abort ${when}, CC's records are kept through the latest request that got a reply`, () => {
		writeCc(jsonl([...promptRecords, ...roundRecords, ...stoppedRecords]));
		const calls = [];
		const extended = extendCleanSession({ ...byRequest, request }, [...turn, ...more], cwd, model, (session, tail, answersRequest) => {
			calls.push([tail, answersRequest]);
			session.importMessages(convertPiMessages(tail).anthropicMessages);
		});
		assert.deepEqual(calls, [[[...turn, ...more].slice(request.cursor), true]]);
		assert.equal(extended.keptRecords, ccRecords.length + kept.length);
		const records = readFileSync(sessionPath(extended.sessionId, cwd), "utf-8").trim().split("\n").map(JSON.parse);
		assert.deepEqual(records.slice(0, extended.keptRecords).map((r) => r.uuid), [...ccRecords, ...kept].map((r) => r.uuid));
		const [reply, ...rest] = records.slice(extended.keptRecords);
		assert.deepEqual([reply.type, reply.parentUuid, reply.message.model], ["assistant", kept.at(-1).uuid, model]);
		assert.equal(extended.resumeAt, rest.at(-1)?.uuid, "a session that ends with results is resumed at them");
		assert.deepEqual(rest.flatMap((r) => r.message.content.map((b) => b.content)), more.length ? [] : ["OMP's result a", "OMP's result b"]);
	});
}

test("in a conversation's first turn, everything through the latest answered request is kept, or nothing", () => {
	const first = { ...byRequest, cursor: 3, cleanCursor: 0, cleanBytes: 0 };
	writeCc();
	const extended = extendCleanSession({ ...first, request: { uuid: "u1", cursor: 1 } }, history.slice(0, 2), cwd, model, importTail);
	assert.equal(extended.keptRecords, 2);
	assert.equal(extended.convertedMessages, 1);
	assert.equal(extendCleanSession({ ...first, request: { uuid: "unwritten", cursor: 1 } }, history.slice(0, 2), cwd, model, importTail), undefined);
	assert.equal(extendCleanSession(first, history.slice(0, 2), cwd, model, importTail), undefined);
});

test("a request from before the clean prefix, or one that CC hasn't written, leaves the prefix as it was measured", () => {
	for (const request of [{ uuid: "u1", cursor: 1 }, { uuid: "unwritten", cursor: 3 }]) {
		writeCc(jsonl([...promptRecords, ...roundRecords]));
		const calls = [];
		const extended = extendCleanSession({ ...byRequest, request }, turn, cwd, model, (_session, tail, answersRequest) => calls.push([tail.length, answersRequest]));
		assert.equal(extended.keptRecords, ccRecords.length);
		assert.deepEqual(calls, [[4, false]]);
	}
});

test("parallel results stay together when a steer came in between them", () => {
	writeCc(jsonl([...promptRecords, ...roundRecords]));
	const messages = [...turn.slice(0, 5), { role: "user", content: "interleaved steer" }, turn[5], { role: "assistant", content: [{ type: "text", text: "after steer" }] }];
	const extended = extendCleanSession({ ...byRequest, request: { uuid: "u2", cursor: 3 } }, messages, cwd, model, (session, tail) => session.importMessages(convertPiMessages(tail).anthropicMessages));
	const records = readFileSync(sessionPath(extended.sessionId, cwd), "utf-8").trim().split("\n").map(JSON.parse);
	const [, results, steer, reply] = records.slice(extended.keptRecords);
	assert.deepEqual(results.message.content.map((b) => [b.tool_use_id, b.content]), [["toolu_a", "OMP's result a"], ["toolu_b", "OMP's result b"]]);
	assert.deepEqual([steer.message.role, steer.message.content], ["user", "interleaved steer"]);
	assert.equal(reply.message.role, "assistant");
});

test("a request ends with the notes that CC adds after its last message, whether or not the reply is written yet", () => {
	const end = (records, uuid, more = "") => {
		const data = Buffer.from(ccText + jsonl(records) + more);
		const found = requestEnd(data, uuid);
		if (found) assert.equal(JSON.parse(data.subarray(0, found.bytes).toString().trim().split("\n").at(-1)).uuid, found.uuid, "the bytes go through that entry");
		return found?.uuid;
	};
	const prompt = [promptRecords[0], { type: "queue-operation", sessionId: sid, note: "after u2" }, promptRecords[1], { ...base, type: "attachment", uuid: "a2b", parentUuid: "a2", attachment: { type: "environment" } }];
	assert.equal(end([], "u2"), undefined, "CC has not written the prompt yet");
	assert.equal(end(prompt, "u2", '{"type":"assistant","uuid":"t1","parentUuid":"a2b"'), "a2b", "the reply is still being written");
	assert.equal(end(prompt.slice(0, 1), "u2", JSON.stringify(promptRecords[1])), "u2", "a line without its end can still be cut short");
	assert.equal(end(prompt, "u1"), "a1", "an older request ends before its own reply");
	assert.equal(end([...prompt, { ...stoppedRecords[1], parentUuid: "a2b" }], "u2"), "a2b", "the user stopped it before the reply said anything");

	// A message that comes in while a tool runs gets an entry of its own, which names the message it came from.
	const queued = (uuid, parentUuid, source_uuid) => ({ ...base, type: "attachment", uuid, parentUuid, attachment: { type: "queued_command", source_uuid, prompt: "and this" } });
	const steered = [...promptRecords, ...roundRecords, queued("a4", "a3", "steer"), queued("a5", "a4", "report")];
	assert.equal(end(steered, "u2"), "a2", "the reply ends the request before it");
	assert.equal(end(steered, "u4"), "a5");
	assert.equal(end(steered, "steer"), "a5");
});

test("messages added to CC's session follow its last entry under the model that wrote them", () => {
	const reply = [{ type: "thinking", thinking: "plan", signature: "signed" }, { type: "text", text: "half a rep" }];
	const added = (messages, more = "") => {
		const path = writeCc(more);
		const { resumeAt } = appendToSession(sid, cwd, model, (session) => session.importMessages(messages));
		const text = readFileSync(path, "utf-8");
		assert.ok(text.startsWith(ccText + more), "CC's records are untouched");
		return { resumeAt, records: text.slice(ccText.length).trim().split("\n").filter(Boolean).map(JSON.parse) };
	};
	const half = added([{ role: "assistant", content: reply }]);
	assert.equal(half.resumeAt, undefined, "a session that ends with a reply is resumed as it is");
	assert.equal(half.records.length, 1);
	const [{ parentUuid, sessionId, version, message }] = half.records;
	assert.deepEqual([parentUuid, sessionId, version, message.model, message.content], ["r1", sid, "2.1.308", model, reply]);

	const running = added([
		{ role: "assistant", content: [...reply, { type: "tool_use", id: "toolu_a", name: "Read", input: {} }] },
		{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "No result provided", is_error: true }] },
	]);
	assert.deepEqual(running.records.map((r) => r.type), ["assistant", "user"]);
	assert.equal(running.resumeAt, running.records[1].uuid, "a session that ends with results is resumed at them");

	const prompt = [
		{ ...base, type: "user", uuid: "u2", parentUuid: "r1", message: { role: "user", content: "current question" } },
		{ ...base, type: "attachment", uuid: "a2", parentUuid: "u2", attachment: { type: "environment" } },
		{ type: "custom-title", sessionId: sid, uuid: "title", customTitle: "a copy's title" },
	].map((record) => `${JSON.stringify(record)}\n`).join("");
	assert.equal(added([], prompt).resumeAt, "a2", "a session that ends with a prompt is resumed at CC's notes on it");
});

test("verifyWrittenSession skips metadata records without sessionId and handles 0-record files", () => {
	const file = join(ccDir, "verify-meta.jsonl");
	writeFileSync(file, [
		JSON.stringify({ type: "file-history-snapshot", messageId: "m0" }),
		JSON.stringify({ type: "user", sessionId: sid, uuid: "u1", message: { role: "user", content: "hi" } }),
		JSON.stringify({ type: "summary", summary: "done" }),
	].join("\n") + "\n");
	assert.deepEqual(verifyWrittenSession(file, sid, 3), []);

	const emptyFile = join(ccDir, "verify-empty.jsonl");
	writeFileSync(emptyFile, "");
	assert.deepEqual(verifyWrittenSession(emptyFile, sid, 0), []);
});

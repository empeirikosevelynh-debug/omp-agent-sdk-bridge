// Brings Claude Code's session file up to OMP's history without regenerating what
// Claude Code already wrote. Rebuilding from OMP's messages alone can't reproduce
// the records CC adds on its own (resume placeholders, environment/date/output-style
// attachments), so a rebuilt request diverged right after the system prompt and the
// whole conversation had to be written to the prompt cache again.

import { randomUUID } from "crypto";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from "fs";
import { dirname } from "path";
import { getSessionPath, normalizeProjectPath, openSession, serializeRecord, Session } from "cc-session-io";

export function sessionPath(sessionId: string, cwd: string): string {
	return getSessionPath(sessionId, normalizeProjectPath(cwd), process.env.CLAUDE_CONFIG_DIR);
}

function writeMirror(path: string, data: string, flag: "w" | "wx"): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, data, { encoding: "utf-8", mode: 0o600, flag });
}

/** cc-session-io's save() has no mode option for a newly imported session. */
export function writeNewMirror(session: Session): void {
	const records = session.records;
	if (records.length > 0) writeMirror(session.jsonlPath, records.map(serializeRecord).join("\n") + "\n", "wx");
}

export function sessionFileBytes(sessionId: string, cwd: string): number | undefined {
	try {
		const path = sessionPath(sessionId, cwd);
		const stat = statSync(path);
		if (!stat.isFile()) throw new Error("Claude mirror path is not a regular file");
		// A stat can succeed for a regular file the SDK can't open (ACLs, mode bits).
		closeSync(openSync(path, "r"));
		return stat.size;
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

/** Whether Claude Code's session file already holds the transcript entry `uuid`. */
export function sessionFileHasEntry(sessionId: string, cwd: string, uuid: string): boolean {
	let text: string;
	try {
		text = readFileSync(sessionPath(sessionId, cwd), "utf8");
	} catch {
		return false;
	}
	return text.split("\n").some((line) => {
		if (!line.includes(uuid)) return false;
		try { return JSON.parse(line).uuid === uuid; } catch { return false; }
	});
}

/**
 * Where a request ends in the data of Claude Code's file, found by the message `uuid` it ended with: its last transcript
 * entry, and the bytes through it. Claude Code adds entries of its own after that message, such as its environment note.
 * Undefined while it hasn't written them.
 */
export function requestEnd(data: Buffer, uuid: string): { uuid: string; bytes: number } | undefined {
	let end: { uuid: string; bytes: number } | undefined;
	let start = 0;
	// Complete lines only: Claude Code may be mid-write.
	for (let lineEnd = data.indexOf(0x0a); lineEnd >= 0; lineEnd = data.indexOf(0x0a, start)) {
		const line = data.subarray(start, lineEnd);
		start = lineEnd + 1;
		if (!end && !line.includes(uuid)) continue;
		let entry: { type?: string; uuid?: string; parentUuid?: string | null; attachment?: { source_uuid?: string } };
		try { entry = JSON.parse(line.toString("utf-8")); } catch { continue; }
		if (!entry.uuid) continue;
		if (!end) {
			// A message that arrived mid-turn gets an entry of its own, which names the message it came from.
			if (entry.uuid === uuid || entry.attachment?.source_uuid === uuid) end = { uuid: entry.uuid, bytes: start };
		// The reply, or Claude Code's note that the user stopped it.
		} else if (entry.type === "assistant" || entry.type === "user") break;
		else if (entry.parentUuid === end.uuid) end = { uuid: entry.uuid, bytes: start };
	}
	return end;
}

export interface CleanState {
	sessionId: string;
	/** OMP messages the file mirrors. */
	cursor: number;
	/** OMP messages represented by cleanBytes; unlike cursor, this does not advance during a query. */
	cleanCursor?: number;
	/** Bytes of the file that mirror priors[0..cleanCursor) as CC wrote them. */
	cleanBytes?: number;
	/** The latest request that got a reply: the uuid of the message it ended with, and how many of the prior messages it held. */
	request?: { uuid: string; cursor: number };
	/** A query completed: the whole file is clean, through the final assistant message after `cursor`. */
	completed?: boolean;
	needsRebuild?: boolean;
	/** An aborted CC process may still be writing to the old file. */
	forceRotate?: boolean;
}

interface Appended {
	keptRecords: number;
	totalRecords: number;
	/** The entry to resume at. */
	resumeAt: string | undefined;
}

export interface Extended extends Appended {
	sessionId: string;
	cleanBytes: number | undefined;
	convertedMessages: number;
}

/**
 * After a completed query the file is extended in place. After an aborted or
 * failed one, CC's records are kept verbatim through its latest request that got
 * a reply, or else through the bytes measured when the query started (into a fresh
 * id when an orphan writer may still be flushing), and OMP's later messages are
 * converted after them. `answersRequest` says that the first of those is the reply
 * to the request before it. Undefined when there is nothing to keep; the caller
 * then rebuilds from OMP's history.
 */
export function extendCleanSession<M extends { role?: string }>(
	state: CleanState,
	priorMessages: readonly M[],
	cwd: string,
	model: string | undefined,
	importTail: (session: Session, messages: M[], answersRequest: boolean) => void,
): Extended | undefined {
	let { sessionId, cursor } = state;
	let answersRequest = false;
	if (state.completed && !state.needsRebuild) {
		// CC already wrote the final assistant message that follows `cursor`.
		if (priorMessages[cursor]?.role === "assistant") cursor++;
	} else {
		const { cleanBytes, cleanCursor, request } = state;
		if (cleanBytes === undefined || cleanCursor === undefined || !Number.isSafeInteger(cleanCursor) || cleanCursor < 0 || cleanCursor > priorMessages.length) return undefined;
		const file = readFileSync(sessionPath(sessionId, cwd));
		// Keeping CC's records for a request keeps the cache entry it wrote: converting
		// the turn from OMP's messages diverged from what was sent, and past the API's
		// 20-block cache lookback nothing after the system prompt was read.
		const end = request && request.cursor >= cleanCursor ? requestEnd(file, request.uuid) : undefined;
		answersRequest = end !== undefined;
		cursor = end ? request!.cursor : cleanCursor;
		const bytes = file.subarray(0, end?.bytes ?? cleanBytes);
		const lastLine = bytes.lastIndexOf(0x0a);
		if (lastLine < 0) return undefined;
		const targetId = state.forceRotate ? randomUUID() : sessionId;
		const lines = bytes.subarray(0, lastLine).toString("utf-8").split("\n").filter(Boolean).map((line) => {
			const record = JSON.parse(line) as Record<string, unknown>;
			if ("sessionId" in record) record.sessionId = targetId;
			return JSON.stringify(record);
		});
		writeMirror(sessionPath(targetId, cwd), lines.join("\n") + "\n", state.forceRotate ? "wx" : "w");
		sessionId = targetId;
	}
	const tail = priorMessages.slice(cursor);
	const appended = appendToSession(sessionId, cwd, model, (session) => importTail(session, tail, answersRequest));
	return { sessionId, cleanBytes: sessionFileBytes(sessionId, cwd), convertedMessages: tail.length, ...appended };
}

/**
 * Adds messages to a session that Claude Code has written. Their replies carry `model`: Claude Code drops signed
 * thinking that another model wrote. If the session doesn't end with a reply then, it has to be resumed at its last entry.
 * Otherwise Claude Code takes the turn for an interrupted one and puts a reply of its own before the next message.
 */
export function appendToSession(sessionId: string, cwd: string, model: string | undefined, importMessages: (session: Session) => void): Appended {
	const { messages, records, projectPath, jsonlPath } = openSession({ sessionId, projectPath: cwd, claudeDir: process.env.CLAUDE_CONFIG_DIR });
	// openSession() takes no model. The first message has the other fields that new entries repeat, such as `version`.
	const session = new Session({ ...messages[0], sessionId, projectPath, jsonlPath, model, records: [...records], fileExists: true });
	importMessages(session);
	session.save();
	// Only links of the conversation have a parent, unlike a copy's title.
	const last = session.records.filter((record) => "parentUuid" in record).at(-1);
	return {
		keptRecords: records.length, totalRecords: session.records.length,
		resumeAt: last?.type === "assistant" ? undefined : last?.uuid as string | undefined,
	};
}

// Two offline OMP processes, the same provider key/project/Claude config, and a
// writer that keeps its old mirror open while the successor builds its history.
// Then a disk that is full for one turn.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mock } from "bun:test";

const { appendFileSync, closeSync, openSync, readFileSync, statSync, writeFileSync } = fs;
let diskFull = false;
mock.module("fs", () => ({
	...fs,
	writeFileSync(path, data, options) {
		if (!diskFull) return writeFileSync(path, data, options);
		writeFileSync(path, data.slice(0, data.length / 2), options);
		throw new Error("ENOSPC: no space left on device, write");
	},
}));

const cwd = process.env.OCB_CONTRACT_DIR;
if (!cwd) throw new Error("Run through tests/run-contract.mjs");
process.env.PI_CODING_AGENT_DIR = join(cwd, "bridge");
process.env.CLAUDE_CONFIG_DIR = join(cwd, "bridge", "cc");
const { __test } = await import("../src/index.ts");
const { sessionPath } = await import("../src/session-extend.ts");
const turn = (question, answer = "answer") => [
	{ role: "user", content: question, timestamp: 1 },
	{ role: "assistant", content: [{ type: "text", text: answer }], timestamp: 2 },
];
const sync = (messages, key) => __test.syncSharedSession(messages, cwd, undefined, "claude-haiku-5-5", key).sessionId;
const mirror = (text) => sync(turn(text), "shared-provider-session-key");
if (process.argv[2] === "writer") {
	const id = mirror("first writer's history");
	const fd = openSync(sessionPath(id, cwd), "a");
	try {
		console.log(id);
		await once(process.stdin, "data");
		appendFileSync(fd, '{"type":"marker","note":"first writer was still closing"}\n');
	} finally {
		closeSync(fd);
		process.stdin.pause();
	}
} else {
	const child = spawn(process.execPath, [import.meta.path, "writer"], { stdio: ["pipe", "pipe", "inherit"] });
	const exit = once(child, "exit");
	try {
		const [chunk] = await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
		const first = chunk.toString().trim();
		const umask = process.platform === "win32" ? undefined : process.umask(0o022);
		let second;
		try {
			second = mirror("second writer's history");
		} finally {
			if (umask !== undefined) process.umask(umask);
		}
		if (umask !== undefined) assert.equal(statSync(sessionPath(second, cwd)).mode & 0o777, 0o600, "cold mirrors are private even under umask 022");
		assert.notEqual(first, second);
		child.stdin.end("close\n");
		assert.equal((await exit)[0], 0);
		assert.match(readFileSync(sessionPath(first, cwd), "utf8"), /first writer's history[\s\S]*first writer was still closing/);
		assert.match(readFileSync(sessionPath(second, cwd), "utf8"), /second writer's history/);
		assert.doesNotMatch(readFileSync(sessionPath(second, cwd), "utf8"), /first writer/);
	} finally {
		if (child.exitCode === null) child.kill();
		await exit;
	}
	console.log("ok   a cold writer cannot replace another process's still-open Claude mirror");

	const key = "full-disk";
	const history = [1, 2, 3, 4, 5].flatMap((n) => turn(`question ${n}`, `answer ${n}`));
	sync(history.slice(0, 8), key);
	// The fifth turn failed at first, so its retry goes on from what the mirror held before it.
	__test.getSharedSession(key).needsRebuild = true;
	diskFull = true;
	assert.throws(() => sync(history, key), /ENOSPC/);
	diskFull = false;
	const said = readFileSync(sessionPath(sync(history, key), cwd), "utf8").match(/(?:question|answer) \d/g);
	assert.deepEqual(said, [1, 2, 3, 4, 5].flatMap((n) => [`question ${n}`, `answer ${n}`]));
	console.log("ok   a mirror that a full disk cut off is written anew, so Claude misses nothing");
}

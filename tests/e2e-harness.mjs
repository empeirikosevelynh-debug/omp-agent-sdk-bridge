// Runs the real OMP CLI with this bridge and the real Claude Code against a scripted
// stand-in for the Messages API on localhost. No login, no usage: Claude Code gets a
// dummy token and the local URL through its documented variables, and nothing from the
// caller's environment. Tests read what reached the "model" from `requests`.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { after } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const omp = join(root, "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js");
const refreshTimer = join(dirname(fileURLToPath(import.meta.url)), "e2e-refresh-timer.mjs");

const MODEL = "claude-bridge/claude-opus-5-6";
/** Goes into every main prompt, so a request can be told apart from a subagent's. */
export const MAIN = "MAIN-REQUEST";

// --- Reading requests ---

const blocksOf = (content) => typeof content === "string" ? [{ type: "text", text: content }] : content ?? [];
const blockText = (block) => block.type === "text" ? block.text
	: block.type === "tool_result" ? blocksOf(block.content).map(blockText).join("\n")
	: block.type === "tool_use" ? JSON.stringify(block.input) : "";

/** The conversation as { role, type, text }, one entry per content block, in order. */
export const parts = (request) => request.messages.flatMap((message) =>
	blocksOf(message.content).map((block) => ({ role: message.role, type: block.type, text: blockText(block) })));
export const conversation = (request) => parts(request).map((part) => part.text).join("\n");
export const systemText = (request) => blocksOf(request.system).map(blockText).join("\n");
/** Every tool call of the conversation as { name, failed, result }, in order. */
export const toolCalls = (request) => {
	const blocks = request.messages.flatMap((message) => blocksOf(message.content));
	return blocks.filter((block) => block.type === "tool_use").map(({ id, name }) => {
		const answer = blocks.find((block) => block.type === "tool_result" && block.tool_use_id === id);
		return { name, failed: Boolean(answer?.is_error), result: answer && blockText(answer) };
	});
};
/** Everything a request asks Claude, apart from how long the reply may be. */
export const asked = ({ max_tokens, metadata, userAgent, at, repeated, ...request }) => JSON.stringify(request);
/** OMP keeps a prompt cache alive by having the last request sent again, if possible for one token of reply. */
export const isRefresh = (request) => request.max_tokens === 1 || Boolean(request.repeated);
export const toolNamed = (request, name) => (request.tools ?? []).find((tool) => tool.name === `mcp__custom-tools__${name}`);

/** "Main", a subagent's name, or undefined for side requests such as titles. */
export function agentOf(request) {
	const text = conversation(request);
	return text.includes(MAIN) ? "Main" : text.match(/SUBTASK-(\w+)/)?.[1];
}
/** When a question of `sideQuestions` was asked, in words and by the clock, or undefined for any other request. */
export const askedOnTheSide = (request) => conversation(request).match(/SIDE-QUESTION (?<when>.*) at (?<time>\d+)/)?.groups;
/** What the prompt cache compares: tools, system prompt and messages, block by block, without the marks for the cache. */
export const promptBlocks = ({ tools, system, messages }) => [
	...tools, ...blocksOf(system), ...messages.flatMap(({ role, content }) => blocksOf(content).map((block) => ({ role, ...block }))),
].map(({ cache_control, ...block }) => block);

// --- The scripted model ---

/** Anthropic's answer to a plan login that it does not serve through a third-party app. */
export const REFUSAL = "Third-party apps now draw from your extra usage, not your plan limits. Add more at claude.ai/settings/usage and keep going.";
export const REFUSED = { type: "invalid_request_error", message: REFUSAL };
export const OVERLOADED = { type: "overloaded_error", message: "Overloaded" };

const say = (text) => ({ type: "text", text });
/** A block's text the way it is streamed. */
const wireText = (block) => block.type === "tool_use" ? JSON.stringify(block.input) : block.thinking ?? block.text;

/**
 * An orchestrator that dispatches `plan.tasks` in one `task` call, waits for every
 * result and says ORCHESTRATION-COMPLETE, and subagents that write one file each.
 * - plan.first: tool calls the main agent makes before it dispatches, one per reply
 * - plan.beside: tool calls it makes in the same reply as its first `task` call, ahead of it
 * - plan.shortNames: it and its subagents call tools by OMP's names, without Claude Code's prefix
 * - plan.meanwhile: tool call it makes once while subagents run, instead of waiting
 * - plan.second: { after, tasks }: tasks it dispatches once `after` results are in and the other subagents are busy
 * - plan.followUp: with every result in, it sends each subagent another message and waits for the answers
 * - plan.remark, task.remark: text after the `task` call, or after the subagent's `write` call
 * - plan.cut: { before, error, pause }: the first reply with the text `before` breaks off there, because the connection
 *   drops or, with `error`, because the API reports that error, such as OVERLOADED. With `pause`, it goes on after so
 *   many milliseconds
 * - plan.thinks: every reply starts with signed thinking, which takes so many milliseconds
 * - plan.refresh: { delay, error }: how the API answers cache refreshes, instead of at once with one token
 * - task.delay: milliseconds the subagent's first reply takes
 * - task.busy: seconds the subagent spends in its first tool call
 * - task.first: tool calls the subagent makes before it reports, one per reply
 * - task.lost: so many times, the connection drops when the subagent has thought about its report but not said a word
 * - task.ask: the subagent messages Main before it finishes
 * - task.refused: the API refuses the subagent's requests with REFUSAL
 */
export function orchestrator(plan) {
	const result = (task) => task.refused ? REFUSAL : `RESULT-${task.name}.`;
	const remark = (from) => from.remark ? [say(from.remark)] : [];
	const allTasks = [...plan.tasks, ...(plan.second?.tasks ?? [])];
	const call = (name, input) => ({ type: "tool_use", name: plan.shortNames ? name : `mcp__custom-tools__${name}`, input });
	const busy = new Set();
	let { cut } = plan;
	let thoughts = 0;
	const thinking = (takes = 0) => ({ type: "thinking", thinking: "Considering it.", signature: `signed-${++thoughts}`, takes });
	const losses = Object.fromEntries(allTasks.map(({ name, lost = 0 }) => [name, lost]));
	const dispatch = (tasks, beside = []) => ({ blocks: [...beside, call("task", {
		context: "# Goal\nSHARED-CONTEXT for every subagent",
		tasks: tasks.map((task) => ({
			name: task.name, agent: task.agent ?? "task", solutionSpace: "one fix",
			...(task.isolated ? { isolated: true } : {}),
			task: `# Target\n${task.name.toLowerCase()}.txt\n# Change\nSUBTASK-${task.name}\n# Acceptance\nfile exists; skip gates and formatters`,
		})),
	}), ...remark(plan)] });
	const reply = (request) => {
		if (askedOnTheSide(request)) return { blocks: [say("SIDE-ANSWER")] };
		const agent = agentOf(request);
		const text = conversation(request);
		const calls = request.messages.flatMap((message) => blocksOf(message.content)).filter((block) => block.type === "tool_use");
		const called = (tool) => calls.filter((block) => block.name === tool || block.name.endsWith(`__${tool}`));
		if (agent === "Main") {
			if (plan.first?.[calls.length]) return { blocks: [plan.first[calls.length]] };
			if (!called("task").length) {
				if (plan.trigger && !text.includes(plan.trigger)) return { blocks: [say("Nothing to orchestrate yet.")] };
				return dispatch(plan.tasks, plan.beside);
			}
			const heard = parts(request).filter((part) => part.type !== "tool_use").map((part) => part.text).join("\n");
			if (plan.second && called("task").length < 2) {
				const ready = busy.size === plan.tasks.length && plan.tasks.filter((task) => heard.includes(result(task))).length >= plan.second.after;
				if (ready || calls.length > 60) return dispatch(plan.second.tasks);
				return { blocks: [call("bash", { command: "sleep 1" })] };
			}
			if (allTasks.every((task) => heard.includes(result(task)))) {
				const silent = plan.followUp ? allTasks.filter((task) => !heard.includes(`ANSWER-${task.name}.`)) : [];
				if (!silent.length) return { blocks: [say("ORCHESTRATION-COMPLETE")] };
				if (!called("write").length) return { blocks: silent.map((task) => call("write", { path: `agent://${task.name}`, content: `FOLLOW-UP-${task.name}.` })) };
			}
			if (plan.meanwhile && !calls.some((block) => JSON.stringify(block.input) === JSON.stringify(plan.meanwhile.input))) return { blocks: [plan.meanwhile] };
			return { blocks: [calls.length < 90 ? call("wait", {}) : say("GAVE-UP")] };
		}
		const task = allTasks.find((candidate) => candidate.name === agent);
		if (!task) return { blocks: [say("medium")] };
		if (task.refused) return { error: REFUSED };
		if (text.includes(`FOLLOW-UP-${task.name}.`)) return { blocks: [say(`ANSWER-${task.name}.`)] };
		if (task.first?.[calls.length]) return { blocks: [task.first[calls.length]] };
		if (task.busy && !calls.length) {
			busy.add(task.name);
			return { blocks: [call("bash", { command: `sleep ${task.busy}` })] };
		}
		if (toolNamed(request, "write") && !calls.length) {
			return { delay: task.delay, blocks: [call("write", { path: `${task.name.toLowerCase()}.txt`, content: `made by ${task.name}\n` }), ...remark(task)] };
		}
		if (task.ask && called("write").length < 2) return { blocks: [call("write", { path: "agent://Main", content: `QUESTION-FROM-${task.name}` })] };
		if (losses[agent]-- > 0) return { blocks: [thinking()], cut: {} };
		return { delay: calls.length ? 0 : task.delay, blocks: [say(result(task))] };
	};
	return (request) => {
		if (isRefresh(request)) return { blocks: [say("o")], ...plan.refresh };
		const answer = reply(request);
		if (plan.thinks && answer.blocks) answer.blocks.unshift(thinking(plan.thinks));
		if (!cut || !answer.blocks?.some((block) => wireText(block).includes(cut.before))) return answer;
		const broken = { ...answer, cut };
		cut = undefined;
		return broken;
	};
}

async function mockApi(decide, promptTokens) {
	const requests = [];
	const cached = new Set();
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const json = (status, value) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(req.method === "HEAD" ? undefined : JSON.stringify(value));
		};
		if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) return json(req.method === "HEAD" ? 200 : 404, { type: "error", error: { type: "not_found_error", message: "mock" } });
		if (req.url.includes("count_tokens")) return json(200, { input_tokens: 1000 });
		const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const known = cached.has(asked(request));
		cached.add(asked(request));
		Object.assign(request, { userAgent: req.headers["user-agent"] ?? "", at: Date.now(), repeated: known && promptTokens > 0 });
		const id = requests.push(request);
		const { delay = 0, blocks, error, cut } = decide(request);
		if (error) return json(400, { type: "error", error });
		if (delay) await new Promise((resolve) => { setTimeout(resolve, delay); });
		const content = blocks.map((block, i) => block.type === "tool_use" ? { ...block, id: `toolu_mock_${id}_${i}` } : block);
		const stop = isRefresh(request) ? "max_tokens" : blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn";
		const usage = { input_tokens: 100, cache_creation_input_tokens: known ? 0 : promptTokens, cache_read_input_tokens: known ? promptTokens : 0, output_tokens: 1 };
		const message = { id: `msg_mock_${id}`, type: "message", role: "assistant", model: request.model, content: [], stop_reason: null, stop_sequence: null, usage };
		if (!request.stream) return json(200, { ...message, content, stop_reason: stop });
		res.writeHead(200, { "content-type": "text/event-stream", "request-id": `req_mock_${id}` });
		const send = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		send({ type: "message_start", message });
		for (const [index, block] of content.entries()) {
			const text = wireText(block);
			const end = cut?.before ? text.indexOf(cut.before) : -1;
			const delta = (part) => send({ type: "content_block_delta", index, delta: {
				tool_use: { type: "input_json_delta", partial_json: part }, thinking: { type: "thinking_delta", thinking: part }, text: { type: "text_delta", text: part },
			}[block.type] });
			send({ type: "content_block_start", index, content_block: {
				tool_use: { ...block, input: {} }, thinking: { type: "thinking", thinking: "", signature: "" }, text: { type: "text", text: "" },
			}[block.type] });
			delta(end < 0 ? text : text.slice(0, end));
			if (end >= 0) {
				// What was sent has to arrive before the connection goes.
				await new Promise((resolve) => { setTimeout(resolve, cut.pause ?? 300); });
				if (cut.pause) delta(text.slice(end));
				else if (cut.error) {
					send({ type: "error", error: cut.error });
					return res.end();
				} else return req.socket.destroy();
			}
			if (block.signature) {
				await new Promise((resolve) => { setTimeout(resolve, block.takes); });
				send({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature } });
			}
			send({ type: "content_block_stop", index });
		}
		if (cut && !cut.before) {
			await new Promise((resolve) => { setTimeout(resolve, 300); });
			return req.socket.destroy();
		}
		send({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } });
		send({ type: "message_stop" });
		res.end();
	});
	await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
	return { requests, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

// --- Running OMP ---

/** Every run's throwaway home is in here. It all goes at the end, because OMP's background process outlives OMP. */
const homes = mkdtempSync(join(tmpdir(), "ocb-e2e-"));
after(async () => {
	// Windows doesn't delete a folder that a program still uses.
	for (let tries = 60; tries; tries--) {
		try { return rmSync(homes, { recursive: true, force: true }); } catch { /* still in use */ }
		await new Promise((resolve) => { setTimeout(resolve, 250); });
	}
	console.warn(`Left behind, because a program still uses it: ${homes}`);
});

/**
 * Runs OMP once in a throwaway home and git project, and resolves when it exits.
 * `prompt` is typed at the start. With `typed`, OMP stays open like its terminal UI, and each
 * entry ({ on, text }) is typed once `on` happened: a tool name (that tool started), "<subagent> done",
 * "text" (a reply has shown its first words) or "turn 1 over". Without `text`, it is the Esc key.
 * With `sideQuestions`, every agent asks one of OMP's side questions whenever it runs a command, once while it thinks
 * after that, once while it writes its report, and after its turn.
 * `config` is OMP's config.yml, `files` are other files in the home by their path, and `env` is added to the
 * child's otherwise bare environment.
 * With `refreshAfter`, OMP refreshes a prompt cache after that many milliseconds, and the API reports
 * prompts that are large enough for it: read from the cache if it saw the same request before, written if not.
 * Once an agent's refresh arrives, the project has the file "refreshed-<agent>", so a command can wait for it.
 */
export async function runOmp(t, { prompt, plan, typed, sideQuestions, config = "", files = {}, env = {}, refreshAfter, timeout = 60_000 }) {
	const home = mkdtempSync(join(homes, "home-"));
	const project = join(home, "project");
	const answer = orchestrator(plan);
	const api = await mockApi((request) => {
		if (isRefresh(request)) writeFileSync(join(project, `refreshed-${agentOf(request)}`), "");
		return answer(request);
	}, refreshAfter ? 50_000 : 0);
	t.after(() => api.close());
	const temp = join(home, "tmp");
	for (const dir of [project, temp]) mkdirSync(dir, { recursive: true });
	for (const [path, text] of Object.entries({ ".omp/agent/config.yml": config, ...files })) {
		mkdirSync(dirname(join(home, path)), { recursive: true });
		writeFileSync(join(home, path), text);
	}
	const questions = join(home, "side-questions.mjs");
	if (sideQuestions) writeFileSync(questions, `export default ${askOnTheSide}`);
	writeFileSync(join(project, "AGENTS.md"), "PROJECT-RULE: keep files short.\n");
	const childEnv = {
		...Object.fromEntries(["PATH", "Path", "SystemRoot", "ComSpec", "PATHEXT"].flatMap((name) => process.env[name] ? [[name, process.env[name]]] : [])),
		HOME: home, USERPROFILE: home, TMPDIR: temp, TEMP: temp, TMP: temp, TERM: "dumb", NO_COLOR: "1",
		NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
		// Nothing may use the throwaway home for long once OMP has exited. Its background process isn't in its
		// process tree, and by default waits 15 seconds for the session to come back.
		OMP_DAEMON_IDLE_GRACE_MS: "200", OMP_DAEMON_RESUME_LEASE_GRACE_MS: "200", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
		ANTHROPIC_AUTH_TOKEN: "local-mock-only", ANTHROPIC_BASE_URL: api.url, REFRESH_AFTER_MS: String(refreshAfter), ...env,
	};
	const git = (...args) => run("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", ...args], { cwd: project, env: childEnv, timeout: 10_000 });
	await git("init", "-q");
	await git("add", ".");
	await git("commit", "-qm", "init");

	const extensions = [join(root, "src", "index.ts"), ...(refreshAfter ? [refreshTimer] : []), ...(sideQuestions ? [questions] : [])];
	const args = [omp, "--approval-mode", "yolo", ...extensions.flatMap((path) => ["-e", path]), "--model", MODEL];
	const { code, output } = typed
		? await run("bun", [...args, "--mode", "rpc"], { cwd: project, env: childEnv, timeout, drive: rpcDriver(prompt, typed) })
		: await run("bun", [...args, "-p", prompt], { cwd: project, env: childEnv, timeout });
	const of = (agent) => api.requests.filter((request) => agentOf(request) === agent);
	return { code, output, project, requests: api.requests, main: of("Main"), of };
}

/** An OMP extension, written to a file by `runOmp`. OMP itself asks how far a subagent is only after two minutes, and only on a real screen. */
function askOnTheSide(pi) {
	const ask = (ctx, when) => setTimeout(() => {
		ctx.runEphemeralTurn({ promptText: `SIDE-QUESTION ${when} at ${Date.now()}` }).catch((error) => console.error("A side question failed:", error));
	});
	let called = false;
	const moments = { thinking_delta: "while it thinks", text_delta: "in the middle of a reply" };
	pi.on("tool_execution_start", (event, ctx) => { if (event.toolName === "bash") ask(ctx, "during a command"); });
	pi.on("tool_execution_end", () => { called = true; });
	pi.on("message_update", (event, ctx) => {
		const { type } = event.assistantMessageEvent;
		if (!called || !moments[type]) return;
		ask(ctx, moments[type]);
		delete moments[type];
	});
	pi.on("agent_end", (_event, ctx) => { ask(ctx, "after the turn"); });
}

function run(command, args, { cwd, env, timeout, drive }) {
	return new Promise((resolve, reject) => {
		// Claude Code and OMP's helpers can outlive OMP and write to the home again, so all of it ends together.
		const windows = process.platform === "win32";
		const child = spawn(command, args, { cwd, env, detached: !windows, stdio: [drive ? "pipe" : "ignore", "pipe", "pipe"] });
		const end = () => {
			if (!windows) try { process.kill(-child.pid, "SIGKILL"); } catch { /* nothing is left */ }
			// taskkill finds the others through OMP. Once OMP has exited, its PID can belong to any other program.
			else if (child.exitCode === null) spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
		};
		let output = "";
		const timer = setTimeout(() => { output += `\n[stopped after ${timeout} ms]`; end(); }, timeout);
		child.stderr.on("data", (data) => { output += data; });
		if (drive) drive(child, (line) => { output += line; });
		else child.stdout.on("data", (data) => { output += data; });
		child.on("error", reject);
		child.on("close", (code) => { clearTimeout(timer); end(); resolve({ code, output }); });
	});
}

/** OMP's JSON-lines mode: type the prompt, then each follow-up, and close once the session settles. */
function rpcDriver(prompt, typed) {
	return (child, log) => {
		const pending = [...typed];
		const seen = new Set();
		let turns = 0;
		let closing;
		const send = (command) => child.stdin.write(`${JSON.stringify(command)}\n`);
		const happened = (name) => {
			seen.add(name);
			while (pending.length && seen.has(pending[0].on)) {
				const { text } = pending.shift();
				// Leaves OMP a moment to park the tool call or queue the result.
				setTimeout(send, 300, text ? { type: "prompt", message: text, streamingBehavior: "steer" } : { type: "abort" });
			}
		};
		createInterface({ input: child.stdout }).on("line", (line) => {
			let event;
			try { event = JSON.parse(line); } catch { return; }
			if (event.type === "ready") {
				send({ type: "set_subagent_subscription", level: "progress" });
				send({ type: "prompt", message: prompt });
			}
			if (event.type === "tool_execution_start") happened(event.toolName);
			if (event.type === "subagent_lifecycle" && event.payload.status !== "started") happened(`${event.payload.id} done`);
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") happened("text");
			if (event.type === "agent_start") clearTimeout(closing);
			if (event.type === "agent_end") happened(`turn ${++turns} over`);
			// A background result can still start a turn just after this one settled.
			if (event.type === "session_settled" && !pending.length) closing = setTimeout(() => child.stdin.end(), 1500);
			if (event.type === "message_end" && event.message?.role === "assistant") {
				for (const block of event.message.content ?? []) if (block.type === "text") log(`${block.text}\n`);
				if (event.message.errorMessage) log(`ERROR ${event.message.errorMessage}\n`);
			}
		});
	};
}

// OMP's "orchestrate" keyword through the bridge, end to end (see e2e-harness.mjs):
//   node --test tests/e2e-orchestrate.mjs
// Each test states what the same run does when OMP talks to the API itself.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { MAIN, OVERLOADED, REFUSAL, REFUSED, agentOf, asked, askedOnTheSide, conversation, isRefresh, parts, promptBlocks, runOmp, systemText, toolCalls, toolNamed } from "./e2e-harness.mjs";

const NOTICE = "User message: orchestration request.";
const prompt = `orchestrate ${MAIN}: build the files`;
const use = (name, input) => ({ type: "tool_use", name, input });
const bash = (command) => use("mcp__custom-tools__bash", { command });
const todo = use("todo", { op: "init", list: [{ phase: "Build", items: ["Write the files"] }] });
const completed = (run) => {
	assert.equal(run.code, 0, run.output);
	assert.match(run.output, /ORCHESTRATION-COMPLETE/);
};
/** Twelve subagents, all busy at once: OMP runs eight on its main thread and hosts the others in worker threads, a few seconds later. */
const twelve = (busy) => Array.from({ length: 12 }, (_, i) => ({ name: `Worker${String.fromCharCode(65 + i)}`, busy }));
/**
 * Two tool calls, the second of which runs until the agent's prompt cache is refreshed meanwhile, for 30 seconds at most.
 * OMP gives a refresh up if there is no reply yet, and the first one can take long, because Claude Code has to start for it.
 */
const untilRefreshed = (agent) => [bash("true"), bash(`rm -f refreshed-${agent}; for i in {1..120}; do [ -e refreshed-${agent} ] && break; sleep 0.25; done`)];
/** An agent's cache refreshes, each with the agent's last request before it and the first one after it. */
const refreshesOf = (requests) => requests.flatMap((refresh, i) => isRefresh(refresh) ? [{
	refresh,
	last: requests.slice(0, i).findLast((request) => !isRefresh(request)),
	next: requests.slice(i).find((request) => !isRefresh(request)),
}] : []);
/** How often the main agent dispatched subagents. */
const dispatches = (run) => parts(run.main.at(-1)).filter((part) => part.type === "tool_use" && part.text.includes("SHARED-CONTEXT")).length;
/** The conversation part that carries `text`, in the first main request that has it. */
const partWith = (run, text) => run.main.flatMap(parts).find((part) => part.type !== "tool_use" && part.text.includes(text));

describe("orchestrate through the bridge", { concurrency: 3 }, () => {
	test("the keyword's notice reaches Claude ahead of the typed text, and every request names the bridge", async (t) => {
		const run = await runOmp(t, { prompt, plan: { tasks: [{ name: "Alpha" }, { name: "Scouty", agent: "scout" }, { name: "Revy", agent: "reviewer" }] } });
		completed(run);
		assert.ok(existsSync(join(run.project, "alpha.txt")), "the subagent's work lands in the project");
		const first = conversation(run.main[0]);
		assert.ok(first.includes(NOTICE), "the hidden notice is delivered");
		assert.ok(first.indexOf(NOTICE) < first.indexOf(prompt), "notice first, then the user's text, as OMP orders them");
		for (const request of run.requests) assert.match(request.userAgent, /client-app\/omp-agent-sdk-bridge\//);
	});

	test("Claude reads the whole `task` description", async (t) => {
		const run = await runOmp(t, { prompt, plan: { tasks: [{ name: "Alpha" }] } });
		completed(run);
		const { description } = toolNamed(run.main[0], "task");
		assert.ok(!description.endsWith("[truncated]"), `cut at ${description.length} characters`);
		for (const agent of ["scout", "reviewer", "security-reviewer", "task", "sonic"]) assert.ok(description.includes(`- \`${agent}\``), agent);
	});

	test("tools called by the short names that the notice uses run once, in subagents too", async (t) => {
		const run = await runOmp(t, { prompt, plan: { shortNames: true, beside: [todo], tasks: [{ name: "Alpha" }, { name: "Beta" }] } });
		completed(run);
		for (const name of ["Alpha", "Beta"]) {
			assert.equal(run.of(name).filter((request) => !toolCalls(request).length).length, 1, `${name} starts once`);
			assert.deepEqual(toolCalls(run.of(name).at(-1)).map((call) => [call.name, call.failed]), [["write", false]]);
		}
		assert.deepEqual(toolCalls(run.main.at(-1)).filter((call) => call.failed), []);
	});

	test("each call in a reply gets its own result, whatever names Claude uses", async (t) => {
		// OMP offers `lsp` as a command in `bash`, but takes a direct call as well.
		const beside = [todo, use("no_such_tool", {}), use("lsp", { action: "status" })];
		const run = await runOmp(t, { prompt, plan: { beside, tasks: [{ name: "Alpha" }] } });
		completed(run);
		const [list, unknown, lsp, task] = toolCalls(run.main.at(-1));
		assert.match(list.result, /Write the files/);
		assert.ok(unknown.failed);
		assert.match(unknown.result, /no_such_tool/);
		assert.match(lsp.result, /language server/i);
		assert.match(task.result, /Alpha/);
	});

	test("a subagent gets its role, the shared context and its completion rules", async (t) => {
		const run = await runOmp(t, { prompt, plan: { tasks: [{ name: "Alpha" }, { name: "Beta" }] } });
		completed(run);
		const system = systemText(run.of("Alpha")[0]);
		for (const text of ["⁂ Role", "SHARED-CONTEXT for every subagent", "⁂ Coop", "verification is main agent's job", "⁂ Completion"]) assert.ok(system.includes(text), text);
		assert.ok(!systemText(run.main[0]).includes("⁂ Role"), "the main agent has no subagent block");
	});

	test("a long stretch of silent work gets no text that OMP didn't write", async (t) => {
		const steps = Array.from({ length: 7 }, (_, i) => bash(`echo step ${i}`));
		const run = await runOmp(t, { prompt, typed: [], plan: { first: steps, tasks: [{ name: "Alpha" }] } });
		completed(run);
		const sinceThePrompt = parts(run.main[steps.length]).slice(parts(run.main[0]).length);
		assert.deepEqual(sinceThePrompt.filter((part) => part.type === "text"), []);
	});

	test("a result or question that arrives mid-turn is not presented as the user's message", async (t) => {
		const run = await runOmp(t, { prompt, plan: { meanwhile: bash("sleep 3"), tasks: [{ name: "Alpha" }, { name: "Asker", ask: true, delay: 500 }] } });
		completed(run);
		for (const text of ["RESULT-Alpha", "QUESTION-FROM-Asker"]) {
			const part = partWith(run, text);
			assert.ok(part, `${text} reaches the orchestrator`);
			assert.ok(!part.text.includes("The user sent a new message"), `${text} is labelled as the user's`);
		}
	});

	test("the user's own mid-turn message stays theirs when a result arrives with it", async (t) => {
		const run = await runOmp(t, {
			prompt, typed: [{ on: "Alpha done", text: "TYPED-MEANWHILE keep it short" }],
			plan: { meanwhile: bash("sleep 5"), tasks: [{ name: "Alpha" }, { name: "Beta", delay: 4000 }] },
		});
		completed(run);
		const typed = partWith(run, "TYPED-MEANWHILE");
		assert.equal(typed?.role, "user");
		assert.ok(!typed.text.includes("RESULT-Alpha"), "the subagent's result is a message of its own");
	});

	test("the keyword works in a message typed while a turn is running", async (t) => {
		const run = await runOmp(t, {
			prompt: `${MAIN}: look around first`, typed: [{ on: "bash", text: "orchestrate BUILD-NOW" }],
			plan: { first: [bash("sleep 3")], trigger: "BUILD-NOW", tasks: [{ name: "Alpha" }] },
		});
		completed(run);
		const text = conversation(run.main.find((request) => conversation(request).includes("BUILD-NOW")));
		assert.ok(text.includes(NOTICE) && text.indexOf(NOTICE) < text.indexOf("BUILD-NOW"));
	});

	test("a long `wait` stays in the turn when background tasks are switched on", async (t) => {
		const run = await runOmp(t, {
			prompt, plan: { tasks: [{ name: "Alpha", delay: 5000 }] },
			env: { CLAUDE_AUTO_BACKGROUND_TASKS: "1", CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "2000" },
		});
		completed(run);
		assert.ok(!run.main.some((request) => conversation(request).includes("This tool call was withdrawn")), "the call was withdrawn");
	});

	test("a failed command's long output arrives whole, also with a short time limit for MCP tools", async (t) => {
		const run = await runOmp(t, {
			prompt, env: { MCP_TOOL_TIMEOUT: "2000" },
			plan: { first: [bash("sleep 3; for i in {1..300}; do printf '%0100d\\n' $i; done; exit 3")], tasks: [{ name: "Alpha" }] },
		});
		completed(run);
		const [{ result }] = toolCalls(run.main.at(-1));
		const output = Array.from({ length: 300 }, (_, i) => String(i + 1).padStart(100, "0")).join("\n");
		assert.ok(result.includes(output), `${result.length} characters arrived`);
		assert.match(result, /failed/);
	});

	test("OMP's side questions start with the conversation's latest request, word for word, so Claude reads it from the prompt cache", async (t) => {
		const run = await runOmp(t, {
			prompt, typed: [{ on: "wait", text: "TYPED-MEANWHILE" }], sideQuestions: true,
			plan: { thinks: 400, first: [bash("sleep 1")], tasks: [{ name: "Alpha", busy: 2 }], cut: { before: "-COMPLETE", pause: 1500 } },
		});
		completed(run);
		assert.ok(partWith(run, "TYPED-MEANWHILE"));
		// What OMP adds to the conversation: the reply so far, its reminder and the question.
		const added = {
			"after the turn": ["assistant thinking", "assistant text", "user text", "user text"],
			"during a command": ["assistant thinking", "assistant tool_use", "user tool_result", "user text", "user text"],
			"in the middle of a reply": ["assistant thinking", "assistant text", "user text", "user text"],
			"while it thinks": ["user text", "user text"],
		};
		const about = (question) => `${agentOf(question)} ${askedOnTheSide(question).when}`;
		const questions = run.requests.filter(askedOnTheSide);
		assert.deepEqual(questions.map(about).sort(), ["Alpha", "Main"].flatMap((agent) => Object.keys(added).map((when) => `${agent} ${when}`)));
		for (const question of questions) {
			const { when, time } = askedOnTheSide(question);
			// Claude Code has to start for a question, so the conversation's next request can arrive before it.
			const latest = run.requests.findLast((request) => agentOf(request) === agentOf(question) && !askedOnTheSide(request) && request.at <= time);
			const start = promptBlocks(latest);
			const rest = promptBlocks(question);
			assert.deepEqual(rest.splice(0, start.length), start, about(question));
			// Another effort or thinking setting would lose the cached messages too.
			assert.deepEqual([question.thinking, question.output_config], [latest.thinking, latest.output_config], about(question));
			assert.deepEqual(rest.map((block) => `${block.role} ${block.type}`), added[when], about(question));
			for (const block of rest) {
				if (block.type === "thinking") assert.match(block.signature, /^signed-/, about(question));
				if (block.type === "tool_result") assert.equal(block.content, "No result provided", "OMP's own words for a call that still runs");
			}
		}
	});

	test("after Esc, the next message starts with the latest request that got a reply, word for word", async (t) => {
		const run = await runOmp(t, {
			prompt, plan: { thinks: 100, first: [todo, bash("sleep 20")], tasks: [{ name: "Alpha" }], cut: { before: "-COMPLETE", pause: 5000 } },
			typed: [{ on: "bash" }, { on: "turn 1 over", text: "GO-ON after a command" }, { on: "text" }, { on: "turn 2 over", text: "GO-ON after half a reply" }],
		});
		completed(run);
		for (const [text, added] of [
			["GO-ON after a command", ["assistant thinking", "assistant tool_use", "user tool_result", "user text"]],
			["GO-ON after half a reply", ["assistant text", "user text"]],
		]) {
			const next = run.main.findIndex((request) => conversation(request).includes(text));
			const start = promptBlocks(run.main[next - 1]);
			const rest = promptBlocks(run.main[next]);
			assert.deepEqual(rest.splice(0, start.length), start, text);
			assert.deepEqual(rest.map((block) => `${block.role} ${block.type}`), added, text);
		}
	});

	test("isolated subagents leave the main conversation running", async (t) => {
		const run = await runOmp(t, { prompt, config: "task:\n  isolation:\n    enabled: true\n", plan: { tasks: [{ name: "Alpha", isolated: true }] } });
		completed(run);
	});

	test("the conversation itself ends at once when Anthropic won't serve it from the plan", async (t) => {
		// Without MAIN in its prompt, the stand-in takes the main agent for the refused Alpha.
		const run = await runOmp(t, { prompt: "orchestrate SUBTASK-Alpha", config: "retry:\n  maxDelayMs: 0\n", plan: { tasks: [{ name: "Alpha", refused: true }] } });
		assert.equal(run.code, 1, run.output);
		assert.ok(run.output.includes(REFUSAL));
		assert.doesNotMatch(run.output, /limit reached|retry/i);
	});

	test("a subagent that Anthropic won't serve from the plan fails at once, and nothing suggests a retry", async (t) => {
		// Without a ceiling OMP sits out a usage limit, however long, and sends the request again.
		const run = await runOmp(t, { prompt, config: "retry:\n  maxDelayMs: 0\n", plan: { tasks: [{ name: "Alpha", refused: true }, { name: "Beta" }] } });
		completed(run);
		assert.doesNotMatch(partWith(run, REFUSAL).text, /limit reached|then retry/i);
	});

	test("more subagents than OMP keeps on its main thread all report back, and answer a message sent after that", async (t) => {
		completed(await runOmp(t, { prompt, plan: { tasks: twelve(2), followUp: true }, timeout: 90_000 }));
	});

	test("a second wave leaves the busy subagents of the first one running", async (t) => {
		completed(await runOmp(t, { prompt, plan: { tasks: twelve(8), second: { after: 8, tasks: [{ name: "Late" }] } }, timeout: 90_000 }));
	});

	test("while a tool runs, OMP keeps the prompt cache of every subagent alive, in worker threads too", async (t) => {
		const tasks = twelve().map((task) => ({ ...task, first: untilRefreshed(task.name) }));
		const run = await runOmp(t, { prompt, plan: { tasks }, refreshAfter: 2000, timeout: 90_000 });
		completed(run);
		for (const { name } of tasks) {
			const refreshes = refreshesOf(run.of(name));
			assert.ok(refreshes.length > 0, `${name} gets a refresh`);
			// The cache holds what was sent before, so a refresh has to be the same request again.
			for (const { refresh, last } of refreshes) assert.equal(asked(refresh), asked(last), name);
		}
	});

	test("a refresh repeats the last request also with the user's own hooks and with Claude Code's notes switched on", async (t) => {
		const hook = (event) => [{ hooks: [{ type: "command", command: `echo '${JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: `HOOK-${event}` } })}'` }] }];
		const hooks = Object.fromEntries(["SessionStart", "UserPromptSubmit", "PostToolUse"].map((event) => [event, hook(event)]));
		const run = await runOmp(t, {
			prompt, plan: { first: untilRefreshed("Main"), tasks: [{ name: "Alpha" }] }, refreshAfter: 2000,
			files: {
				".claude/settings.json": JSON.stringify({ hooks }),
				".omp/agent/claude-bridge.json": JSON.stringify({ provider: { claudeHooks: true, strictMcpConfig: false } }),
			},
		});
		completed(run);
		const refreshes = refreshesOf(run.main);
		assert.ok(refreshes.length > 0, "a request is sent again as it was");
		for (const { refresh, last } of refreshes) assert.equal(asked(refresh), asked(last));
		for (const event in hooks) assert.ok(conversation(refreshes.at(-1).refresh).includes(`HOOK-${event}`), event);
	});

	test("a tool's result doesn't wait for a refresh that is still being answered", async (t) => {
		const run = await runOmp(t, { prompt, plan: { first: untilRefreshed("Main"), refresh: { delay: 20_000 }, tasks: [{ name: "Alpha" }] }, refreshAfter: 2000 });
		completed(run);
		const [{ refresh, last, next }] = refreshesOf(run.main);
		assert.equal(asked(refresh), asked(last));
		assert.ok(next.at - refresh.at < 10_000, `the result went out after ${next.at - refresh.at} ms`);
	});

	test("a refresh that Anthropic won't serve from the plan is the agent's last one, and the work goes on", async (t) => {
		const run = await runOmp(t, { prompt, plan: { first: [...untilRefreshed("Main"), bash("sleep 5")], refresh: { error: REFUSED }, tasks: [{ name: "Alpha" }] }, refreshAfter: 2000 });
		completed(run);
		// Claude Code itself sends a request that got HTTP 400 several times, all at once.
		const refreshed = new Set(refreshesOf(run.main).map(({ last }) => last));
		assert.equal(refreshed.size, 1, "none during the next long command");
	});

	test("a reply that breaks off after its `task` call goes on from there", async (t) => {
		const run = await runOmp(t, { prompt, plan: { remark: "Dispatched, and now I wait.", cut: { before: ", and now" }, tasks: [{ name: "Alpha" }] } });
		completed(run);
		assert.equal(dispatches(run), 1);
	});

	test("so does a subagent's", async (t) => {
		const run = await runOmp(t, { prompt, plan: { cut: { before: ", so I am" }, tasks: [{ name: "Alpha", remark: "Written, so I am done." }, { name: "Beta" }] } });
		completed(run);
		assert.ok(existsSync(join(run.project, "alpha.txt")));
	});

	test("a subagent goes on after losing its connection three times in a row, and its result arrives", async (t) => {
		const run = await runOmp(t, { prompt, plan: { tasks: [{ name: "Alpha", lost: 3 }, { name: "Beta" }] } });
		completed(run);
		assert.equal(dispatches(run), 1);
	});

	test("a text cut short by an overloaded API goes on where it stopped, once it is on the screen", async (t) => {
		const run = await runOmp(t, { prompt, typed: [], plan: { cut: { before: "-COMPLETE", error: OVERLOADED }, tasks: [{ name: "Alpha" }] } });
		completed(run);
		assert.match(conversation(run.main.at(-1)), /\nORCHESTRATION\n[^]*Continue exactly where it stopped/, "OMP's own request to go on");
	});

	test("a refusal in the middle of a reply ends the turn: its `task` call doesn't run, and nothing more is sent", async (t) => {
		const plan = { remark: "Dispatched, and now I wait.", cut: { before: ", and now", error: REFUSED }, tasks: [{ name: "Alpha" }] };
		const run = await runOmp(t, { prompt, typed: [], plan });
		assert.equal(run.code, 0, run.output);
		assert.match(run.output, /ERROR API Error: Third-party apps now draw/);
		assert.equal(run.main.length, 1);
		assert.ok(!existsSync(join(run.project, "alpha.txt")));
	});

	for (const [how, error] of [["a lost connection"], ["an overloaded API", OVERLOADED]]) {
		test(`a command cut short by ${how} never runs as it stands, and Claude is asked again`, async (t) => {
			const run = await runOmp(t, {
				prompt, plan: { first: [bash("echo HALF >> ran.txt; echo WHOLE >> ran.txt")], cut: { before: "; echo WHOLE", error }, tasks: [{ name: "Alpha" }] },
			});
			completed(run);
			assert.equal(readFileSync(join(run.project, "ran.txt"), "utf8"), "HALF\nWHOLE\n");
		});
	}
});

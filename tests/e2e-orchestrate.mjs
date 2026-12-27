// OMP's "orchestrate" keyword through the bridge, end to end (see e2e-harness.mjs):
//   node --test tests/e2e-orchestrate.mjs
// Each test states what the same run does when OMP talks to the API itself.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { MAIN, REFUSAL, conversation, parts, runOmp, systemText, toolNamed } from "./e2e-harness.mjs";

const NOTICE = "User message: orchestration request.";
const prompt = `orchestrate ${MAIN}: build the files`;
const bash = (command) => ({ type: "tool_use", name: "mcp__custom-tools__bash", input: { command } });
const completed = (run) => {
	assert.equal(run.code, 0, run.output);
	assert.match(run.output, /ORCHESTRATION-COMPLETE/);
};
/** Twelve subagents, all busy at once: OMP runs eight on its main thread and hosts the others in worker threads, a few seconds later. */
const twelve = (busy) => Array.from({ length: 12 }, (_, i) => ({ name: `Worker${String.fromCharCode(65 + i)}`, busy }));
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

	test("a subagent gets its role, the shared context and its completion rules", { todo: "OMP's subagent block is not forwarded" }, async (t) => {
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

	test("a result or question that arrives mid-turn is not presented as the user's message", { todo: "every mid-turn message goes in as the user's" }, async (t) => {
		const run = await runOmp(t, { prompt, plan: { meanwhile: bash("sleep 3"), tasks: [{ name: "Alpha" }, { name: "Asker", ask: true, delay: 500 }] } });
		completed(run);
		for (const text of ["RESULT-Alpha", "QUESTION-FROM-Asker"]) {
			const part = partWith(run, text);
			assert.ok(part, `${text} reaches the orchestrator`);
			assert.ok(!part.text.includes("The user sent a new message"), `${text} is labelled as the user's`);
		}
	});

	test("the user's own mid-turn message stays theirs when a result arrives with it", { todo: "both are joined into one user message" }, async (t) => {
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

	test("isolated subagents leave the main conversation running", { todo: "their copy of the bridge takes over the parent's provider" }, async (t) => {
		const run = await runOmp(t, { prompt, config: "task:\n  isolation:\n    enabled: true\n", plan: { tasks: [{ name: "Alpha", isolated: true }] } });
		completed(run);
	});

	test("the conversation itself ends at once when Anthropic won't serve it from the plan", async (t) => {
		// Without MAIN in its prompt, the stand-in takes the main agent for the refused Alpha.
		const run = await runOmp(t, { prompt: "orchestrate SUBTASK-Alpha", config: "retry:\n  maxDelayMs: 0\n", plan: { tasks: [{ name: "Alpha", refused: true }] }, timeout: 20_000 });
		assert.equal(run.code, 1, run.output);
		assert.ok(run.output.includes(REFUSAL));
		assert.doesNotMatch(run.output, /limit reached|retry/i);
	});

	test("a subagent that Anthropic won't serve from the plan fails at once, and nothing suggests a retry", async (t) => {
		// Without a ceiling OMP sits out a usage limit, however long, and sends the request again.
		const run = await runOmp(t, { prompt, config: "retry:\n  maxDelayMs: 0\n", plan: { tasks: [{ name: "Alpha", refused: true }, { name: "Beta" }] }, timeout: 20_000 });
		completed(run);
		assert.doesNotMatch(partWith(run, REFUSAL).text, /limit reached|then retry/i);
	});

	test("more subagents than OMP keeps on its main thread all report back", async (t) => {
		completed(await runOmp(t, { prompt, plan: { tasks: twelve(2) }, timeout: 90_000 }));
	});

	test("each of them answers a message sent after its result", { todo: "the ones in worker threads can't continue their conversation" }, async (t) => {
		completed(await runOmp(t, { prompt, plan: { tasks: twelve(2), followUp: true }, timeout: 90_000 }));
	});

	test("a second wave leaves the busy subagents of the first one running", { todo: "a new subagent registers the provider again, and the ones in worker threads lose their open tool call" }, async (t) => {
		completed(await runOmp(t, { prompt, plan: { tasks: twelve(8), second: { after: 8, tasks: [{ name: "Late" }] } }, timeout: 90_000 }));
	});

	test("a reply that breaks off after its `task` call goes on from there", { todo: "the turn waits forever" }, async (t) => {
		const run = await runOmp(t, { prompt, plan: { remark: "Dispatched, and now I wait.", cut: { before: ", and now" }, tasks: [{ name: "Alpha" }] }, timeout: 25_000 });
		completed(run);
		assert.equal(dispatches(run), 1);
	});

	test("so does a subagent's", { todo: "the subagent never finishes" }, async (t) => {
		const run = await runOmp(t, { prompt, plan: { cut: { before: ", so I am" }, tasks: [{ name: "Alpha", remark: "Written, so I am done." }, { name: "Beta" }] }, timeout: 25_000 });
		completed(run);
		assert.ok(existsSync(join(run.project, "alpha.txt")));
	});

	for (const [how, error] of [["a lost connection", false], ["an overloaded API", true]]) {
		test(`a command cut short by ${how} never runs as it stands, and Claude is asked again`, { todo: "OMP runs the half-written command" }, async (t) => {
			const run = await runOmp(t, {
				prompt, plan: { first: [bash("echo HALF >> ran.txt; echo WHOLE >> ran.txt")], cut: { before: "; echo WHOLE", error }, tasks: [{ name: "Alpha" }] },
				timeout: 25_000,
			});
			completed(run);
			assert.equal(readFileSync(join(run.project, "ran.txt"), "utf8"), "HALF\nWHOLE\n");
		});
	}
});

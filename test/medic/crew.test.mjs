import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createCrew } from "../../src/crew.mjs";
import { createLog } from "../../src/log.mjs";
import { readLines } from "../../src/store.mjs";
import { createOrigin, makeWorld } from "../fixtures/world.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

async function night(root, { mode = "good", overrides = {}, limits = { maxItems: 1, maxIdle: 2 } } = {}) {
  process.env.FAKE_TIRION_MODE = mode;
  const world = makeWorld(root, overrides);
  const log = createLog({ home: world.home, print: () => {} });
  const crew = createCrew({ config: world.config, github: world.github, sonar: world.sonar, log, sleep: world.sleep });
  const state = await crew.start(limits);
  return { world, state, entries: readLines(log.file) };
}

test("a red pull request is made green, proven, announced and merged", async () => {
  const { root } = createOrigin();
  const { world, state, entries } = await night(root);
  const result = state.results[7];
  assert.equal(result.outcome, "green");
  assert.equal(result.merged, true);
  assert.equal(result.sourceLines, 0);
  assert.deepEqual(result.testFiles, ["test/lib/sum.test.mjs"]);
  assert.equal(result.hollow[0].caught, true);
  assert.equal(result.coverage, 100);
  assert.equal(world.hasTests(), true);
  assert.deepEqual(world.events().map((event) => event.type), ["comment", "label", "merge"]);
  assert.match(world.events()[0].body, /quality gate is green/);
  assert.ok(entries.some((entry) => entry.action === "checkpoint saved"));
  const report = readFileSync(join(world.home, "MORNING_REPORT.md"), "utf8");
  assert.match(report, /1 pull requests made green \(1 merged\), 0 need you/);
  assert.match(report, /hollow-out checks passed/);
});

test("a change that adds a suppression marker is thrown away and the pull request is parked", async () => {
  const { root } = createOrigin();
  const before = makeWorld(root).headSha();
  const { world, state, entries } = await night(root, { mode: "cheat", overrides: { maxRounds: 2 }, limits: { maxItems: 2, maxIdle: 2 } });
  assert.equal(state.results[7].outcome, "parked");
  assert.equal(world.headSha(), before, "nothing was pushed");
  assert.equal(entries.filter((entry) => entry.action === "verdict: rejected").length, 2, "two rounds, both rejected");
  assert.ok(state.results[7].reasons.some((reason) => reason.includes("suppression marker")));
  assert.deepEqual(world.events().map((event) => event.type), ["comment", "label"]);
  assert.match(readFileSync(join(world.home, "MORNING_REPORT.md"), "utf8"), /Needs you/);
});

test("a test that still passes on a hollow module is rejected", async () => {
  const { root } = createOrigin();
  const { world, state } = await night(root, { mode: "weak", overrides: { maxRounds: 1 } });
  assert.equal(state.results[7].outcome, "parked");
  assert.ok(state.results[7].reasons.some((reason) => reason.includes("hollow")));
  assert.equal(world.hasTests(), false);
});

test("a change to protected configuration is rejected", async () => {
  const { root } = createOrigin();
  const { state } = await night(root, { mode: "wander", overrides: { maxRounds: 1 } });
  assert.ok(state.results[7].reasons.some((reason) => reason.includes("protected path")));
});

test("killed mid-job, the crew resumes from its checkpoint and repeats no finished step", async () => {
  const { root } = createOrigin();
  const logFile = join(makeWorld(root).home, "run-log.jsonl");
  const child = spawn(process.execPath, [join(HERE, "../fixtures/crew-child.mjs"), root], { env: { ...process.env, FAKE_TIRION_MODE: "hang" }, stdio: "ignore", detached: true });
  const started = Date.now();
  while (!readLines(logFile).some((entry) => entry.action === "Tirion started work on the brief")) {
    assert.ok(Date.now() - started < 30_000, "the child never reached the Surgeon");
    await new Promise((done) => setTimeout(done, 50));
  }
  process.kill(-child.pid, "SIGKILL");
  await new Promise((done) => child.once("exit", done));

  const { state, entries } = await night(root);
  assert.equal(state.results[7].outcome, "green");
  assert.equal(state.starts, 2);
  const resumed = entries.find((entry) => entry.action === "RESUMED from checkpoint");
  assert.match(resumed.note, /not repeated: \[triage, prepare\]; continuing at surgeon/);
  assert.equal(entries.filter((entry) => entry.action === "read the gate").length, 1, "triage ran once across both processes");
  assert.equal(entries.filter((entry) => entry.action === "checked out the branch").length, 1, "prepare ran once across both processes");
});

test("with nothing red the crew idles and reports", async () => {
  const { root } = createOrigin();
  await night(root);
  const { state, entries } = await night(root, { limits: { maxItems: 1, maxIdle: 2 } });
  assert.equal(Object.keys(state.results).length, 1);
  assert.ok(entries.some((entry) => entry.action === "morning report written"));
});

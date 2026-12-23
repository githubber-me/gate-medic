import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig, missingSettings } from "../../src/config.mjs";
import { mustRun, run } from "../../src/exec.mjs";
import { createGitHub } from "../../src/github.mjs";
import { checkChange, coverageFromLcov } from "../../src/guardrails.mjs";
import { stubFor } from "../../src/hollow.mjs";
import { createLog } from "../../src/log.mjs";
import { buildReport } from "../../src/report.mjs";
import { coversCommit, createSonar, describeCondition } from "../../src/sonar.mjs";
import { appendLine, readJson, readLines, writeJson } from "../../src/store.mjs";
import { createTirionProvider, parseResult, runTirion } from "../../src/tirion.mjs";
import { buildBrief, parkedComment } from "../../src/tools.mjs";

const config = loadConfig({}, {});
const respond = (status, body) => async () => ({ ok: status < 400, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)), json: async () => body });

test("config reads the environment and reports what is missing", () => {
  const loaded = loadConfig({ MEDIC_REPO: "a/b", MEDIC_MAX_ROUNDS: "3", MEDIC_TEST_PATHS: "t/, u/" });
  assert.equal(loaded.repoUrl, "https://github.com/a/b.git");
  assert.equal(loaded.maxRounds, 3);
  assert.deepEqual(loaded.testPaths, ["t/", "u/"]);
  assert.deepEqual(missingSettings(loaded), ["GITHUB_TOKEN", "SONAR_TOKEN", "SONAR_PROJECT"]);
});

test("store survives a missing file, a broken file and a cut-off log line", () => {
  const dir = mkdtempSync(join(tmpdir(), "gm-store-"));
  assert.deepEqual(readJson(join(dir, "none.json"), { a: 1 }), { a: 1 });
  writeFileSync(join(dir, "bad.json"), "{nope");
  assert.equal(readJson(join(dir, "bad.json"), null), null);
  writeJson(join(dir, "deep/ok.json"), { b: 2 });
  assert.deepEqual(readJson(join(dir, "deep/ok.json")), { b: 2 });
  appendLine(join(dir, "log.jsonl"), { n: 1 });
  writeFileSync(join(dir, "log.jsonl"), '{"n":1}\n{"n":2', { flag: "w" });
  assert.deepEqual(readLines(join(dir, "log.jsonl")), [{ n: 1 }]);
  assert.deepEqual(readLines(join(dir, "absent.jsonl")), []);
});

test("log writes a timestamped line", () => {
  const dir = mkdtempSync(join(tmpdir(), "gm-log-"));
  const printed = [];
  const log = createLog({ home: dir, now: () => new Date("2026-12-23T00:00:00Z"), print: (line) => printed.push(line) });
  log.write("triage", "read the gate", { pr: 3, note: "red" });
  assert.match(printed[0], /2026-12-23T00:00:00.000Z \| triage +\| PR#3 read the gate \| red/);
  assert.equal(readLines(log.file)[0].pr, 3);
});

test("run captures output, reports a missing command and kills on timeout", async () => {
  assert.equal((await run(process.execPath, ["-e", "console.log(1)"])).stdout.trim(), "1");
  assert.equal((await run("definitely-not-a-command-xyz")).code, 127);
  const slow = await run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 200 });
  assert.equal(slow.timedOut, true);
  await assert.rejects(mustRun(process.execPath, ["-e", "process.exit(3)"]), /failed \(3\)/);
});

test("GitHub client shapes pull requests and raises on errors", async () => {
  const raw = { number: 4, title: "T", head: { ref: "f", sha: "abc", repo: { full_name: "a/b" } }, base: { ref: "main" }, user: { login: "bot", type: "Bot" }, labels: [{ name: "gate-medic" }], html_url: "u" };
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push([options.method, url]);
    if (url.endsWith("/files?per_page=100")) return respond(200, [{ filename: "lib/x.mjs" }])();
    if (url.includes("/pulls?")) return respond(200, [raw])();
    if (url.endsWith("/merge")) return respond(405, { message: "not mergeable" })();
    if (url.endsWith("/comments")) return respond(201, "")();
    return respond(200, raw)();
  };
  const github = createGitHub({ repo: "a/b", token: "t", fetchImpl });
  const [pull] = await github.listOpenPulls();
  assert.deepEqual({ n: pull.number, bot: pull.isBot, same: pull.sameRepo, labels: pull.labels }, { n: 4, bot: true, same: true, labels: ["gate-medic"] });
  assert.equal((await github.getPull(4)).headRef, "f");
  assert.deepEqual(await github.listFiles(4), ["lib/x.mjs"]);
  assert.equal(await github.comment(4, "hi"), null);
  await github.addLabel(4, "x");
  await assert.rejects(github.merge(4, "abc"), /405: not mergeable/);
  assert.equal(calls.length, 6);
});

test("SonarQube client reads the gate, issues and uncovered files", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("project_pull_requests")) return respond(200, { pullRequests: [{ key: "5", status: { qualityGateStatus: "ERROR" }, commit: { sha: "s1" }, analysisDate: "2026-12-23T01:00:00Z" }] })();
    if (url.includes("project_status")) return respond(200, { projectStatus: { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "10" }, { status: "OK", metricKey: "new_violations" }] } })();
    if (url.includes("issues/search")) return respond(200, { issues: [{ rule: "js:S1", severity: "MAJOR", component: "proj:lib/a.mjs", line: 3, message: "m" }] })();
    if (url.includes("component_tree")) return respond(200, { components: [{ path: "lib/a.mjs", measures: [{ metric: "new_uncovered_lines", period: { value: "4" } }, { metric: "new_coverage", periods: [{ value: "0.0" }] }] }, { path: "lib/b.mjs", measures: [{ metric: "new_uncovered_lines", value: "0" }] }] })();
    return respond(500, {})();
  };
  const sonar = createSonar({ token: "t", project: "proj", fetchImpl });
  const analysis = await sonar.pullAnalysis(5);
  assert.equal(coversCommit(analysis, "s1"), true);
  assert.equal(coversCommit(analysis, "s2"), false);
  assert.equal((await sonar.pullAnalysis(9)).analysed, false);
  assert.equal(coversCommit({ analysed: false }, "s1"), false);
  assert.equal(coversCommit({ analysed: true, sha: null, analysisDate: "2026-12-23T02:00:00Z" }, "s1", "2026-12-23T01:00:00Z"), true);
  const gate = await sonar.gate(5);
  assert.equal(gate.failed.length, 1);
  assert.equal(describeCondition(gate.failed[0]), "coverage on new code: 10 (needs at least 80)");
  assert.equal(describeCondition({ metricKey: "custom", comparator: "GT", errorThreshold: "0" }), "custom: n/a (needs at most 0)");
  assert.deepEqual(await sonar.issues(5), [{ rule: "js:S1", severity: "MAJOR", file: "lib/a.mjs", line: 3, message: "m" }]);
  assert.deepEqual(await sonar.uncoveredFiles(5), [{ file: "lib/a.mjs", coverage: 0, uncovered: 4 }]);
  await assert.rejects(createSonar({ token: "t", project: "p", fetchImpl: respond(401, {}) }).gate(1), /returned 401/);
});

test("guardrails reject gaming and flag large source changes", () => {
  const base = { pullFiles: ["lib/a.mjs"], config };
  const clean = checkChange({ ...base, changes: [{ status: "A", file: "test/lib/a.test.mjs" }], patch: { added: [{ file: "test/lib/a.test.mjs", text: "assert.equal(a(), 1);" }], changedLines: {} } });
  assert.deepEqual(clean.violations, []);
  assert.deepEqual(clean.testFiles, ["test/lib/a.test.mjs"]);
  const bad = checkChange({
    ...base,
    changes: [{ status: "M", file: ".github/workflows/ci.yml" }, { status: "D", file: "lib/a.mjs" }, { status: "M", file: "lib/other.mjs" }, { status: "A", file: "test/lib/b.test.mjs" }],
    patch: { added: [{ file: "test/lib/b.test.mjs", text: "test.skip('x', () => {});" }, { file: "test/lib/b.test.mjs", text: `// ${["eslint", "disable"].join("-")}` }], changedLines: {} }
  });
  assert.equal(bad.violations.length, 6);
  const big = checkChange({ ...base, changes: [{ status: "M", file: "lib/a.mjs" }], patch: { added: [], changedLines: { "lib/a.mjs": 99 } } });
  assert.equal(big.needsHuman, true);
});

test("coverage is read per file and a file missing from the report counts as zero", () => {
  const lcov = "SF:lib/a.mjs\nLF:10\nLH:9\nend_of_record\nSF:/abs/lib/b.mjs\nLF:10\nLH:10\nend_of_record\n";
  assert.equal(coverageFromLcov(lcov, ["lib/a.mjs", "lib/b.mjs"]).percent, 95);
  assert.equal(coverageFromLcov(lcov, ["lib/a.mjs", "lib/c.mjs"]).percent, 0);
  assert.equal(coverageFromLcov(lcov, []).percent, 100);
});

test("hollow stubs keep the export names", () => {
  assert.match(stubFor(["default", "helper"]), /export default function hollow\(\) \{\}\nexport function helper\(\) \{\}/);
});

test("Tirion output is parsed, failures are described and exit 75 is retried", async () => {
  assert.equal(parseResult('{"final_text":"ok"}').final_text, "ok");
  assert.equal(parseResult('noise\n{"final_text":"late"}').final_text, "late");
  assert.equal(parseResult("plain text"), null);
  assert.equal(parseResult("x\n{broken"), null);
  const codes = [75, 1];
  const exec = async () => ({ code: codes.shift(), stdout: "", stderr: "provider lost", timedOut: false });
  const failed = await runTirion({ prompt: "p", cwd: ".", config, exec: async () => ({ code: 143, stdout: "partial", stderr: "", timedOut: false }) });
  assert.deepEqual({ ok: failed.ok, timedOut: failed.timedOut }, { ok: false, timedOut: true });
  const seen = [];
  const provider = createTirionProvider({ config, cwd: ".", exec, hooks: { sleep: async () => {}, onCall: (result) => seen.push(result.attempt) } });
  const reply = await provider.generate({ request: { messages: [{ role: "system", content: "s" }, { role: "user", content: [{ type: "text", text: "fix it" }] }] } });
  assert.match(reply.content, /TIRION DID NOT FINISH \(exit 1\): provider lost/);
  assert.deepEqual(seen, [1, 2]);
  const skipped = await provider.generate({ messages: [{ role: "user", content: "NO-OP: green" }] });
  assert.equal(skipped.content, "Nothing to fix.");
});

test("the brief lists conditions, issues and earlier rejections", () => {
  const brief = buildBrief({
    pull: { number: 2, title: "T", headRef: "f" },
    round: 2,
    failed: [{ metricKey: "new_violations", comparator: "GT", errorThreshold: "0", actualValue: "1" }],
    issues: [{ file: "lib/a.mjs", line: null, rule: "js:S2", message: "bad" }],
    uncovered: [{ file: "lib/a.mjs", uncovered: 3 }],
    config,
    lastReasons: ["tests failed"]
  });
  assert.match(brief, /new issues: 1 \(needs at most 0\)/);
  assert.match(brief, /lib\/a.mjs:\? \[js:S2\] bad/);
  assert.match(brief, /previous round was rejected/);
  assert.match(parkedComment({ reasons: [] }), /no accepted change/);
});

test("the report handles an empty night", () => {
  const report = buildReport({ state: { results: {}, queue: [] }, entries: [], repo: "a/b" });
  assert.match(report, /0 pull requests made green/);
  assert.match(report, /Nothing was rejected/);
});

test("the importer plans small sorted batches", async () => {
  const { planBatches } = await import("../../src/seed.mjs");
  const batches = planBatches(["c", "a", "b", "d", "e"], 2, 2);
  assert.deepEqual(batches.map((batch) => batch.modules), [["a", "b"], ["c", "d"]]);
  assert.equal(batches[0].branch, "import/a");
  assert.equal(planBatches(["x"]).length, 1);
});

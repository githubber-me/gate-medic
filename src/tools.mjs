// The crew's deterministic steps, as Omega tools. Each one reads and writes the pull request's
// "chart" on disk, so a step that is run again after a crash sees what the earlier steps decided
// and does not repeat an effect that already happened.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tool } from "@future-agi/omega-core";
import { checkChange, coverageFromLcov } from "./guardrails.mjs";
import { hollowCheck, restorePendingHollow } from "./hollow.mjs";
import { GATE, coversCommit, describeCondition } from "./sonar.mjs";
import { NO_OP } from "./tirion.mjs";
import { readJson, writeJson } from "./store.mjs";

export const chartPath = (home, pr) => join(home, "charts", `pr-${pr}.json`);

export function buildBrief({ pull, round, failed, issues, uncovered, config, lastReasons = [] }) {
  const lines = [
    `Pull request #${pull.number} ("${pull.title}") on branch ${pull.headRef} fails the SonarQube quality gate. Round ${round}.`,
    "Failed gate conditions:",
    ...failed.map((condition) => `- ${describeCondition(condition)}`)
  ];
  if (uncovered.length > 0) {
    lines.push(
      "",
      "Files with uncovered new lines. Write tests for them:",
      ...uncovered.map((file) => `- ${file.file}: ${file.uncovered} uncovered lines`),
      `Put each test in ${config.testPaths[0]}<module-name>.test.mjs, using node:test and node:assert/strict.`,
      "Test the public behaviour only: normal cases, edge cases and the errors the code throws on bad input.",
      "Every test needs real assertions on returned values. A test must fail if the function body is emptied.",
      `Run the tests with: ${config.testCommand.join(" ")} and make sure they pass.`
    );
  }
  if (issues.length > 0) {
    lines.push("", "Open SonarQube issues on this pull request. Fix each in place with the smallest change:", ...issues.map((issue) => `- ${issue.file}:${issue.line ?? "?"} [${issue.rule}] ${issue.message}`));
  }
  if (lastReasons.length > 0) {
    lines.push("", "The previous round was rejected for these reasons. Do not repeat them:", ...lastReasons.map((reason) => `- ${reason}`));
  }
  lines.push(
    "",
    "Hard rules:",
    `- Only create or edit files under ${config.testPaths.join(", ")} and the files this pull request already changed.`,
    "- Never add comments that suppress analysis or coverage, never skip tests, never edit CI, SonarQube or package configuration.",
    "- Do not change any security hotspot status. Do not commit or push; leave the changes in the working tree."
  );
  return lines.join("\n");
}

export function createTools(deps) {
  const { config, github, sonar, git, log, sleep, now = () => new Date() } = deps;
  const load = (pr) => readJson(chartPath(config.home, pr), { pr });
  const save = (chart) => writeJson(chartPath(config.home, chart.pr), chart);
  const input = { pr: "number", round: "number" };

  const triage = tool({
    name: "triage",
    description: "Read the failed quality gate conditions for a pull request and write the brief for the Surgeon.",
    inputSchema: input,
    execute: async ({ pr, round }) => {
      const previous = load(pr);
      const pull = await github.getPull(pr);
      const gate = await sonar.gate(pr);
      const failedKeys = gate.failed.map((condition) => condition.metricKey);
      const issues = gate.status === GATE.red ? await sonar.issues(pr) : [];
      const uncovered = failedKeys.includes("new_coverage") ? await sonar.uncoveredFiles(pr) : [];
      const pullFiles = await github.listFiles(pr);
      const hotspotOnly = failedKeys.length > 0 && failedKeys.every((key) => key === "new_security_hotspots_reviewed");
      let brief;
      if (gate.status !== GATE.red) brief = `${NO_OP}: the quality gate is ${gate.status}.`;
      else if (!pull.sameRepo) brief = `${NO_OP}: the branch lives in a fork the crew cannot push to.`;
      else if (hotspotOnly) brief = `${NO_OP}: only security hotspots are failing, and a human reviews those.`;
      else brief = buildBrief({ pull, round, failed: gate.failed, issues, uncovered, config, lastReasons: previous.lastReasons });
      const before = previous.before ?? { status: gate.status, failed: gate.failed.map(describeCondition) };
      save({
        ...previous,
        pr,
        round,
        title: pull.title,
        url: pull.url,
        author: pull.author,
        headRef: pull.headRef,
        sameRepo: pull.sameRepo,
        pullFiles,
        before,
        current: { status: gate.status, failed: gate.failed.map(describeCondition) },
        hotspotOnly,
        examine: null,
        push: null,
        gate: null
      });
      log.write("triage", "read the gate", { pr, round, note: gate.status === GATE.red ? gate.failed.map(describeCondition).join("; ") : `gate is ${gate.status}` });
      return { brief, status: gate.status, failed: gate.failed.map(describeCondition) };
    }
  });

  const prepare = tool({
    name: "prepare",
    description: "Check the pull request branch out into the crew's working clone.",
    inputSchema: input,
    execute: async ({ pr }) => {
      const chart = load(pr);
      if (!chart.sameRepo) return { baseSha: null };
      const baseSha = await git.checkoutPull(pr, chart.headRef);
      save({ ...chart, baseSha });
      log.write("orderly", "checked out the branch", { pr, note: `${chart.headRef} at ${baseSha.slice(0, 8)}` });
      return { baseSha };
    }
  });

  const examine = tool({
    name: "examine",
    description: "Check the Surgeon's change against the guardrails, run the tests, and commit it only if it holds up.",
    inputSchema: input,
    execute: async ({ pr, round }) => {
      const chart = load(pr);
      const finish = async (verdict, reasons, extra = {}) => {
        if (verdict !== "ok" && chart.baseSha) await git.resetTo(chart.baseSha);
        save({ ...chart, examine: { verdict, reasons, ...extra } });
        log.write("examiner", verdict === "ok" ? "accepted the change" : `verdict: ${verdict}`, { pr, round, note: reasons.join("; ") || undefined });
        return { verdict, reasons };
      };
      if (!chart.baseSha) return finish("no-change", ["nothing was checked out"]);
      if (restorePendingHollow(config.home)) log.write("examiner", "restored a file left hollow by a crash", { pr });
      const changes = await git.stagedChanges(chart.baseSha);
      if (changes.length === 0) return finish("no-change", ["the Surgeon changed nothing"]);
      const patch = await git.stagedPatch(chart.baseSha);
      const check = checkChange({ changes, patch, pullFiles: chart.pullFiles ?? [], config });
      if (check.violations.length > 0) return finish("rejected", check.violations);
      if (check.needsHuman) return finish("needs-human", [`changes ${check.sourceLines} source lines, above the ${config.maxSourceLines}-line limit for unattended changes`]);

      const lcovFile = join(config.home, "lcov.info");
      const coverageArgs = ["--experimental-test-coverage", "--test-reporter=lcov", `--test-reporter-destination=${lcovFile}`, "--test-reporter=spec", "--test-reporter-destination=stdout"];
      const [command, ...args] = config.testCommand;
      for (let pass = 1; pass <= 2; pass += 1) {
        const result = await git.runIn(command, pass === 1 ? [...args.slice(0, 1), ...coverageArgs, ...args.slice(1)] : args, { timeoutMs: 180_000 });
        if (result.code !== 0) return finish("rejected", [`tests failed on run ${pass}: ${(result.stdout + result.stderr).trim().slice(-300)}`]);
      }
      const hollow = await hollowCheck({ testFiles: check.testFiles, workdir: git.workdir, home: config.home, sourcePaths: config.sourcePaths, testRunner: [command, ...args.slice(0, 1)], runIn: git.runIn });
      const weak = hollow.filter((item) => !item.caught);
      if (weak.length > 0) return finish("rejected", weak.map((item) => `${item.testFile}: ${item.note}`), { hollow });

      const measured = (chart.pullFiles ?? []).filter((file) => config.sourcePaths.some((prefix) => file.startsWith(prefix)));
      let coverage = { percent: 100, perFile: [] };
      try {
        coverage = coverageFromLcov(readFileSync(lcovFile, "utf8"), measured);
      } catch {
        coverage = { percent: 0, perFile: [] };
      }
      if (coverage.percent < config.minLocalCoverage) {
        return finish("rejected", [`local coverage of the pull request's files is ${coverage.percent}%, below ${config.minLocalCoverage}%`], { hollow, coverage });
      }
      const sha = await git.commit(`gate-medic: fix failed quality gate conditions on #${pr} (round ${round})\n\nWritten by Tirion, checked by the Gate Medic examiner.`);
      return finish("ok", [], { hollow, coverage, sha, testFiles: check.testFiles, sourceLines: check.sourceLines, files: changes.map((change) => change.file) });
    }
  });

  const push = tool({
    name: "push",
    description: "Push the accepted commit to the pull request branch, unless the branch moved or it is already there.",
    inputSchema: input,
    execute: async ({ pr }) => {
      const chart = load(pr);
      const done = (result, note) => {
        save({ ...chart, push: result });
        log.write("porter", note, { pr });
        return result;
      };
      if (chart.examine?.verdict !== "ok") return done({ pushed: false, reason: "no accepted change" }, "nothing to push");
      const remote = await git.remoteHead(chart.headRef);
      if (remote === chart.examine.sha) return done({ pushed: true, sha: remote, at: chart.push?.at ?? now().toISOString(), repeated: true }, "commit already on the remote, not pushed again");
      if (remote !== chart.baseSha) return done({ pushed: false, reason: "the branch moved while the crew worked" }, "branch moved, push abandoned");
      await git.push(chart.headRef);
      return done({ pushed: true, sha: chart.examine.sha, at: now().toISOString() }, `pushed ${chart.examine.sha.slice(0, 8)}`);
    }
  });

  const awaitGate = tool({
    name: "await_gate",
    description: "Wait for SonarQube to analyse the pushed commit and read the quality gate.",
    inputSchema: input,
    execute: async ({ pr }) => {
      const chart = load(pr);
      const record = (gate, note) => {
        save({ ...chart, gate });
        log.write("gatekeeper", note, { pr });
        return gate;
      };
      if (!chart.push?.pushed) return record({ status: chart.current?.status ?? GATE.none, failed: chart.current?.failed ?? [], waited: false }, "no new commit, gate unchanged");
      const deadline = Date.now() + config.gateTimeoutMs;
      while (Date.now() < deadline) {
        const analysis = await sonar.pullAnalysis(pr);
        if (coversCommit(analysis, chart.push.sha, chart.push.at)) {
          const gate = await sonar.gate(pr);
          return record({ status: gate.status, failed: gate.failed.map(describeCondition), waited: true }, `SonarQube analysed ${chart.push.sha.slice(0, 8)}: gate ${gate.status}`);
        }
        await sleep(config.gatePollMs);
      }
      return record({ status: "TIMEOUT", failed: ["SonarQube did not analyse the commit in time"], waited: true }, "analysis timed out");
    }
  });

  const decide = tool({
    name: "decide",
    description: "Mark the pull request green, send it round again, or park it for a human.",
    inputSchema: input,
    execute: async ({ pr, round }) => {
      const chart = load(pr);
      const verdict = chart.examine?.verdict ?? "no-change";
      const reasons = [...(chart.examine?.reasons ?? []), ...(chart.gate?.status === GATE.green ? [] : chart.gate?.failed ?? [])];
      let outcome;
      if (chart.gate?.status === GATE.green) outcome = "green";
      else if (!chart.sameRepo || chart.hotspotOnly || verdict === "needs-human" || chart.push?.reason === "the branch moved while the crew worked") outcome = "parked";
      else outcome = round < config.maxRounds ? "retry" : "parked";

      const result = { pr, round, outcome, title: chart.title, url: chart.url, before: chart.before, after: chart.gate, verdict, reasons, testFiles: chart.examine?.testFiles ?? [], sourceLines: chart.examine?.sourceLines ?? 0, hollow: chart.examine?.hollow ?? [], coverage: chart.examine?.coverage?.percent ?? null, sha: chart.push?.sha ?? null, merged: false };
      if (outcome === "retry") {
        save({ ...chart, lastReasons: reasons, outcome });
        log.write("gatekeeper", "sent back for another round", { pr, round, note: reasons.join("; ") });
        return result;
      }
      if (!chart.announced) {
        const body = outcome === "green" ? greenComment(result) : parkedComment(result);
        await github.comment(pr, body);
        await github.addLabel(pr, outcome === "green" ? config.greenLabel : config.parkedLabel);
        save({ ...chart, announced: true, outcome });
      }
      const testOnly = result.sourceLines === 0;
      if (outcome === "green" && config.autoMerge && testOnly && result.sha) {
        try {
          await github.merge(pr, result.sha);
          result.merged = true;
        } catch (error) {
          result.mergeNote = error.message;
        }
      }
      log.write("gatekeeper", outcome === "green" ? `gate is green${result.merged ? ", merged" : ", left for a human to merge"}` : "parked for a human", { pr, round, note: outcome === "green" ? undefined : reasons.join("; ") });
      return result;
    }
  });

  return [triage, prepare, examine, push, awaitGate, decide];
}

const list = (items) => items.map((item) => `- ${item}`).join("\n");

export function greenComment(result) {
  const proof = result.hollow.filter((item) => item.caught).map((item) => `\`${item.testFile}\` fails when \`${item.source}\` is hollowed out`);
  return [
    "**Gate Medic: the quality gate is green.**",
    "",
    "Failed before:",
    list(result.before?.failed ?? []),
    "",
    `Fix commit: ${result.sha}. Source lines changed: ${result.sourceLines}. Local coverage of this pull request's files: ${result.coverage}%.`,
    proof.length > 0 ? `\nProof the new tests are real:\n${list(proof)}` : "",
    "",
    "All changes were written by Tirion and checked by SonarQube before this comment was posted."
  ].join("\n");
}

export function parkedComment(result) {
  return ["**Gate Medic: parked for a human.**", "", "The crew stopped without making the gate green. Reasons:", list(result.reasons.length > 0 ? result.reasons : ["no accepted change"]), "", "Nothing was pushed that did not pass the crew's own checks."].join("\n");
}

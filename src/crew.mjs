// The night shift loop. It keeps a durable queue of pull requests with a red quality gate, runs one
// Omega workflow per pull request round, and survives being killed at any point: the queue, the item
// in progress and the workflow checkpoint are all on disk.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createGit } from "./gitops.mjs";
import { createGitHub } from "./github.mjs";
import { createLog } from "./log.mjs";
import { writeReport } from "./report.mjs";
import { GATE, createSonar } from "./sonar.mjs";
import { readJson, writeJson } from "./store.mjs";
import { createTirionProvider } from "./tirion.mjs";
import { createTools } from "./tools.mjs";
import { createCare } from "./workflow.mjs";

const realSleep = (ms) => new Promise((done) => setTimeout(done, ms));

export function createCrew({ config, github, sonar, git, log, sleep = realSleep, exec }) {
  github ??= createGitHub({ repo: config.repo, token: config.githubToken, api: config.githubApi });
  sonar ??= createSonar({ host: config.sonarHost, token: config.sonarToken, project: config.sonarProject });
  git ??= createGit({ workdir: config.workdir, repoUrl: config.repoUrl });
  log ??= createLog({ home: config.home });
  const stateFile = join(config.home, "state.json");
  const stopFile = join(config.home, "STOP");
  const state = readJson(stateFile, { queue: [], current: null, results: {}, tirionCalls: 0, starts: 0, failures: {} });
  const persist = () => writeJson(stateFile, state);

  const provider = createTirionProvider({
    config,
    cwd: config.workdir,
    exec,
    hooks: {
      sleep,
      beforeRun: () => git.discardUncommitted(),
      onCall: (result) => {
        state.tirionCalls += 1;
        persist();
        log.write("surgeon", result.ok ? "Tirion finished" : "Tirion did not finish", { pr: state.current?.pr, note: `exit ${result.code} in ${result.seconds}s, attempt ${result.attempt}${result.sessionId ? `, session ${result.sessionId}` : ""}` });
      }
    }
  });
  const care = createCare({ config, tools: createTools({ config, github, sonar, git, log, sleep }), provider, log });

  // Find open, opted-in pull requests whose gate is red and that the crew has not finished with.
  async function refill() {
    const known = new Set([...Object.keys(state.results).map(Number), ...state.queue.map((item) => item.pr)]);
    const pulls = await github.listOpenPulls();
    let added = 0;
    for (const pull of pulls) {
      if (known.has(pull.number) || !pull.labels.includes(config.optInLabel)) continue;
      if (pull.labels.includes(config.greenLabel) || pull.labels.includes(config.parkedLabel)) continue;
      const analysis = await sonar.pullAnalysis(pull.number);
      if (analysis.status !== GATE.red) continue;
      state.queue.push({ pr: pull.number, round: 1 });
      added += 1;
    }
    persist();
    log.write("dispatcher", "looked for red pull requests", { note: `${pulls.length} open, ${added} added, ${state.queue.length} queued` });
    return added;
  }

  async function treat(item) {
    const output = await care.run(item);
    if (output.outcome === "retry") state.queue.unshift({ pr: item.pr, round: item.round + 1 });
    else state.results[item.pr] = output;
    delete state.failures[item.pr];
    state.current = null;
    persist();
    writeReport({ config, state });
  }

  // maxItems and maxIdle bound the loop for tests; the real run leaves them unset and runs until stopped.
  async function start({ maxItems = Infinity, maxIdle = Infinity } = {}) {
    state.starts += 1;
    persist();
    log.write("dispatcher", "crew started", { note: `start ${state.starts}; ${state.current ? `PR #${state.current.pr} was in progress` : "nothing in progress"}; ${state.queue.length} queued; ${Object.keys(state.results).length} finished` });
    const heartbeat = setInterval(() => log.write("dispatcher", "heartbeat", { note: `${state.current ? `working on PR #${state.current.pr}` : "idle"}; ${state.queue.length} queued; ${Object.keys(state.results).length} finished; ${state.tirionCalls} Tirion runs` }), config.heartbeatMs);
    heartbeat.unref?.();
    let handled = 0;
    let idle = 0;
    let streak = 0;
    try {
      while (handled < maxItems && idle < maxIdle) {
        if (existsSync(stopFile)) {
          log.write("dispatcher", "STOP file found, crew stopping");
          break;
        }
        try {
          if (!state.current) {
            if (state.tirionCalls >= config.maxTirionCalls) {
              log.write("dispatcher", "Tirion run budget reached, taking no new work", { note: `${state.tirionCalls} of ${config.maxTirionCalls}` });
              idle += 1;
              await sleep(config.idlePollMs);
              continue;
            }
            if (state.queue.length === 0 && (await refill()) === 0) {
              idle += 1;
              await sleep(config.idlePollMs);
              continue;
            }
            state.current = state.queue.shift();
            persist();
            log.write("dispatcher", "took a pull request from the queue", { pr: state.current.pr, round: state.current.round });
          }
          await treat(state.current);
          handled += 1;
          idle = 0;
          streak = 0;
        } catch (error) {
          streak += 1;
          const pr = state.current?.pr;
          log.write("dispatcher", "error, backing off", { pr, note: String(error.message).slice(0, 300) });
          if (pr !== undefined) {
            state.failures[pr] = (state.failures[pr] ?? 0) + 1;
            if (state.failures[pr] >= 4) {
              state.results[pr] = { pr, round: state.current.round, outcome: "parked", reasons: [`gave up after repeated errors: ${String(error.message).slice(0, 200)}`], url: `https://github.com/${config.repo}/pull/${pr}`, title: "" };
              state.current = null;
              handled += 1;
            }
          }
          persist();
          await sleep(Math.min(config.backoffBaseMs * 2 ** (streak - 1), config.backoffMaxMs));
        }
      }
    } finally {
      clearInterval(heartbeat);
      const report = writeReport({ config, state });
      log.write("scribe", "morning report written", { note: report });
    }
    return state;
  }

  return { start, refill, state };
}

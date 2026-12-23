// A small world for the tests: a real bare git repository as "origin", and in-memory stand-ins for
// GitHub and SonarQube whose answers are derived from what is actually on the remote branch.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../src/config.mjs";
import { readJson, writeJson } from "../../src/store.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SUM = 'export default function sum(values) {\n  if (!Array.isArray(values)) {\n    throw new Error("expected an array");\n  }\n  return values.reduce((total, value) => total + value, 0);\n}\n';
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function createOrigin() {
  const root = mkdtempSync(join(tmpdir(), "gate-medic-test-"));
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  mkdirSync(origin);
  git(origin, "init", "--quiet", "--bare", "-b", "main");
  mkdirSync(seed);
  git(seed, "init", "--quiet", "-b", "main");
  git(seed, "config", "user.name", "seed");
  git(seed, "config", "user.email", "seed@example.com");
  writeFileSync(join(seed, "README.md"), "target\n");
  git(seed, "add", "-A");
  git(seed, "commit", "--quiet", "-m", "init");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "--quiet", "origin", "main");
  git(seed, "checkout", "--quiet", "-b", "import/sum");
  mkdirSync(join(seed, "lib/sum"), { recursive: true });
  writeFileSync(join(seed, "lib/sum/index.mjs"), SUM);
  git(seed, "add", "-A");
  git(seed, "commit", "--quiet", "-m", "import sum");
  git(seed, "push", "--quiet", "origin", "import/sum");
  return { root, origin, seed };
}

export function makeWorld(root, overrides = {}) {
  const origin = join(root, "origin.git");
  const home = join(root, "medic");
  const eventsFile = join(root, "github-events.json");
  const config = loadConfig(
    {},
    {
      home,
      repo: "acme/target",
      repoUrl: origin,
      workdir: join(home, "work"),
      tirionBin: join(HERE, "fake-tirion.mjs"),
      tirionTimeoutSec: 20,
      gateTimeoutMs: 3_000,
      gatePollMs: 10,
      idlePollMs: 1,
      heartbeatMs: 60_000,
      backoffBaseMs: 1,
      backoffMaxMs: 2,
      ...overrides
    }
  );
  const headSha = () => git(origin, "rev-parse", "refs/heads/import/sum");
  const hasTests = () => git(origin, "ls-tree", "-r", "--name-only", "refs/heads/import/sum").includes("test/lib/sum.test.mjs");
  const record = (event) => writeJson(eventsFile, [...readJson(eventsFile, []), event]);
  const pull = () => ({ number: 7, title: "Import sum", headRef: "import/sum", headSha: headSha(), baseRef: "main", author: "dev", isBot: false, labels: ["gate-medic"], url: "https://example.test/pull/7", sameRepo: true });
  const github = {
    listOpenPulls: async () => [pull()],
    getPull: async () => pull(),
    listFiles: async () => ["lib/sum/index.mjs"],
    comment: async (number, body) => record({ type: "comment", number, body }),
    addLabel: async (number, label) => record({ type: "label", number, label }),
    merge: async (number, sha) => record({ type: "merge", number, sha })
  };
  const red = { status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "0.0" };
  const sonar = {
    pullAnalysis: async () => ({ analysed: true, status: hasTests() ? "OK" : "ERROR", sha: headSha(), analysisDate: new Date().toISOString() }),
    gate: async () => (hasTests() ? { status: "OK", conditions: [], failed: [] } : { status: "ERROR", conditions: [red], failed: [red] }),
    issues: async () => [],
    uncoveredFiles: async () => [{ file: "lib/sum/index.mjs", coverage: 0, uncovered: 4 }]
  };
  return { config, github, sonar, home, headSha, hasTests, events: () => readJson(eventsFile, []), sleep: (ms) => new Promise((done) => setTimeout(done, Math.min(ms, 5))) };
}

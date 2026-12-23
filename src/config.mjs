// Configuration for the Gate Medic crew. Everything comes from environment variables so the same
// code runs on a laptop overnight and inside tests.
import { resolve } from "node:path";

const num = (value, fallback) => (value === undefined || value === "" ? fallback : Number(value));
const list = (value, fallback) => (value ? value.split(",").map((item) => item.trim()).filter(Boolean) : fallback);

export function loadConfig(env = process.env, overrides = {}) {
  const home = resolve(env.MEDIC_HOME ?? ".medic");
  const repo = env.MEDIC_REPO ?? "";
  return {
    home,
    repo,
    repoUrl: env.MEDIC_REPO_URL ?? (repo ? `https://github.com/${repo}.git` : ""),
    workdir: resolve(env.MEDIC_WORKDIR ?? `${home}/work`),
    githubToken: env.GITHUB_TOKEN ?? "",
    githubApi: env.GITHUB_API ?? "https://api.github.com",
    sonarToken: env.SONAR_TOKEN ?? "",
    sonarHost: env.SONAR_HOST ?? "https://sonarcloud.io",
    sonarProject: env.SONAR_PROJECT ?? "",
    optInLabel: env.MEDIC_LABEL ?? "gate-medic",
    greenLabel: "gate-medic:green",
    parkedLabel: "gate-medic:parked",
    autoMerge: (env.MEDIC_AUTO_MERGE ?? "true") === "true",
    maxRounds: num(env.MEDIC_MAX_ROUNDS, 2),
    maxSourceLines: num(env.MEDIC_MAX_SOURCE_LINES, 40),
    minLocalCoverage: num(env.MEDIC_MIN_LOCAL_COVERAGE, 85),
    testPaths: list(env.MEDIC_TEST_PATHS, ["test/lib/"]),
    sourcePaths: list(env.MEDIC_SOURCE_PATHS, ["lib/"]),
    testCommand: list(env.MEDIC_TEST_COMMAND, ["node", "--test", "test/lib/**/*.test.mjs"]),
    tirionBin: env.TIRION_BIN ?? "tirion",
    tirionArgs: list(env.TIRION_ARGS, ["--access", "workspace", "--prompt-permission-mode", "fail-on-ask", "--format", "result-json"]),
    tirionTimeoutSec: num(env.TIRION_TIMEOUT_SEC, 480),
    maxTirionCalls: num(env.MEDIC_MAX_TIRION_CALLS, 120),
    gateTimeoutMs: num(env.MEDIC_GATE_TIMEOUT_MS, 10 * 60_000),
    gatePollMs: num(env.MEDIC_GATE_POLL_MS, 20_000),
    idlePollMs: num(env.MEDIC_IDLE_POLL_MS, 120_000),
    heartbeatMs: num(env.MEDIC_HEARTBEAT_MS, 60_000),
    backoffBaseMs: num(env.MEDIC_BACKOFF_BASE_MS, 30_000),
    backoffMaxMs: num(env.MEDIC_BACKOFF_MAX_MS, 10 * 60_000),
    ...overrides
  };
}

export function missingSettings(config) {
  const required = { MEDIC_REPO: config.repo, GITHUB_TOKEN: config.githubToken, SONAR_TOKEN: config.sonarToken, SONAR_PROJECT: config.sonarProject };
  return Object.entries(required).filter(([, value]) => !value).map(([name]) => name);
}

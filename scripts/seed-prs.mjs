#!/usr/bin/env node
// Opens the pull requests the crew works on overnight: it imports the MIT-licensed "just" utility
// library (https://github.com/angus-c/just) into lib/, two modules per pull request, source only.
// Each pull request therefore arrives with untested new code and a red quality gate.
//
//   node scripts/seed-prs.mjs <path-to-just-clone> [modules-per-pr] [max-prs]
//
// Run it from the repository root on a clean main branch. Needs MEDIC_REPO and GITHUB_TOKEN.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { planBatches } from "../src/seed.mjs";

const [source, size = "2", limit = "45"] = process.argv.slice(2);
const config = loadConfig();
if (!source || !config.repo || !config.githubToken) {
  console.error("Usage: MEDIC_REPO=owner/name GITHUB_TOKEN=... node scripts/seed-prs.mjs <path-to-just-clone> [modules-per-pr] [max-prs]");
  process.exit(2);
}
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const api = async (method, path, body) => {
  const response = await fetch(`${config.githubApi}/repos/${config.repo}${path}`, {
    method,
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${config.githubToken}`, "content-type": "application/json", "user-agent": "gate-medic" },
    body: JSON.stringify(body)
  });
  return { status: response.status, data: await response.json().catch(() => null) };
};

const names = readdirSync(join(source, "packages")).filter((name) => existsSync(join(source, "packages", name, "index.mjs")) && !existsSync(join("lib", name)));
const batches = planBatches(names, Number(size), Number(limit));
await api("POST", "/labels", { name: config.optInLabel, color: "0e8a16", description: "Gate Medic may repair this pull request" });

for (const batch of batches) {
  git("checkout", "--quiet", "-B", batch.branch, "main");
  for (const name of batch.modules) {
    mkdirSync(join("lib", name), { recursive: true });
    cpSync(join(source, "packages", name, "index.mjs"), join("lib", name, "index.mjs"));
  }
  git("add", "lib");
  git("commit", "--quiet", "-m", batch.title);
  git("push", "--quiet", "--force", "origin", batch.branch);
  const opened = await api("POST", "/pulls", { title: batch.title, head: batch.branch, base: "main", body: "Imports library modules without tests. Opened by scripts/seed-prs.mjs as overnight work for Gate Medic." });
  if (opened.status === 201) await api("POST", `/issues/${opened.data.number}/labels`, { labels: [config.optInLabel] });
  console.log(`${batch.branch}: ${opened.status === 201 ? `opened #${opened.data.number}` : `not opened (${opened.status} ${opened.data?.errors?.[0]?.message ?? opened.data?.message ?? ""})`}`);
  await new Promise((done) => setTimeout(done, 1500));
}
git("checkout", "--quiet", "main");

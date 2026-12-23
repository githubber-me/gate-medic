// The morning report: what the crew did overnight, in a form a person can trust in a minute.
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { readLines } from "./store.mjs";

const cell = (text) => String(text ?? "").replaceAll("|", "/").replaceAll("\n", " ");
const hours = (ms) => `${Math.floor(ms / 3_600_000)}h ${Math.round((ms % 3_600_000) / 60_000)}m`;

export function buildReport({ state, entries, repo }) {
  const results = Object.values(state.results ?? {});
  const green = results.filter((result) => result.outcome === "green");
  const merged = green.filter((result) => result.merged);
  const parked = results.filter((result) => result.outcome === "parked");
  const first = entries[0]?.ts;
  const last = entries[entries.length - 1]?.ts;
  const span = first && last ? new Date(last) - new Date(first) : 0;
  const resumes = entries.filter((entry) => entry.action === "RESUMED from checkpoint");
  const boots = entries.filter((entry) => entry.action === "crew started");
  const rejected = entries.filter((entry) => entry.role === "examiner" && entry.action.startsWith("verdict: rejected"));
  const proofs = results.flatMap((result) => (result.hollow ?? []).filter((item) => item.caught));
  const lines = [
    "# Gate Medic morning report",
    "",
    `**${green.length} pull requests made green (${merged.length} merged), ${parked.length} need you, ${(state.queue ?? []).length + (state.current ? 1 : 0)} still in the queue.**`,
    "",
    `Repository: ${repo}. Run: ${first ?? "n/a"} to ${last ?? "n/a"} (${hours(span)}).`,
    ""
  ];
  if (green.length > 0) {
    lines.push("## Made green", "", "| PR | Failed before | Fix commit | Tests added | Source lines changed | Merged |", "|---|---|---|---|---|---|");
    for (const result of green) {
      lines.push(`| [#${result.pr}](${result.url}) ${cell(result.title)} | ${cell((result.before?.failed ?? []).join("; "))} | ${result.sha ? result.sha.slice(0, 8) : "none needed"} | ${(result.testFiles ?? []).length} | ${result.sourceLines ?? 0} | ${result.merged ? "yes" : "no"} |`);
    }
    lines.push("");
  }
  if (parked.length > 0) {
    lines.push("## Needs you", "", "| PR | Why the crew stopped |", "|---|---|");
    for (const result of parked) lines.push(`| [#${result.pr}](${result.url}) ${cell(result.title)} | ${cell((result.reasons ?? []).join("; ") || "no accepted change")} |`);
    lines.push("");
  }
  lines.push("## What the crew refused", "");
  if (rejected.length === 0) lines.push("Nothing was rejected.");
  else for (const entry of rejected) lines.push(`- ${entry.ts} PR #${entry.pr} round ${entry.round}: ${entry.note ?? ""}`);
  lines.push("", "## Proof the new tests are real", "");
  if (proofs.length === 0) lines.push("No hollow-out checks were recorded.");
  else lines.push(`${proofs.length} hollow-out checks passed: each new test was run against an emptied copy of the code it tests, and failed as it should.`);
  lines.push(
    "",
    "## Run facts",
    "",
    `- Tirion runs: ${state.tirionCalls ?? 0}`,
    `- Crew starts: ${boots.length}`,
    `- Resumes from a checkpoint after a stop: ${resumes.length}`,
    ...resumes.map((entry) => `  - ${entry.ts} PR #${entry.pr}: ${entry.note}`),
    `- Errors survived: ${entries.filter((entry) => entry.action === "error, backing off").length}`,
    "- Main branch: the crew never pushes to it. Merges happen only through pull requests with a green gate.",
    ""
  );
  return lines.join("\n");
}

export function writeReport({ config, state }) {
  const entries = readLines(join(config.home, "run-log.jsonl"));
  const text = buildReport({ state, entries, repo: config.repo });
  const file = join(config.home, "MORNING_REPORT.md");
  writeFileSync(file, text);
  return file;
}

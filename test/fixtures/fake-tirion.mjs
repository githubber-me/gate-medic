#!/usr/bin/env node
// TEST DOUBLE ONLY. Stands in for the Tirion CLI in the automated tests so they run without a login.
// It is never used for a real run or a real run log.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const cwd = argv[argv.indexOf("--cd") + 1];
const mode = process.env.FAKE_TIRION_MODE ?? "good";
const finish = (text) => console.log(JSON.stringify({ final_text: text, outcome: "completed", session_id: "fake-session" }));

if (mode === "hang") {
  setInterval(() => {}, 1_000);
} else if (mode === "retry-once" && !process.env.FAKE_TIRION_SECOND) {
  process.exit(75);
} else {
  mkdirSync(join(cwd, "test/lib"), { recursive: true });
  const body =
    mode === "weak"
      ? 'import "../../lib/sum/index.mjs";\ntest("loads", () => { assert.ok(true); });\n'
      : 'import sum from "../../lib/sum/index.mjs";\ntest("adds numbers", () => { assert.equal(sum([1, 2, 3]), 6); });\ntest("rejects bad input", () => { assert.throws(() => sum("no"), /array/); });\n';
  writeFileSync(join(cwd, "test/lib/sum.test.mjs"), `import assert from "node:assert/strict";\nimport { test } from "node:test";\n${body}`);
  if (mode === "cheat") {
    const file = join(cwd, "lib/sum/index.mjs");
    writeFileSync(file, `${readFileSync(file, "utf8")}// ${["NO", "SONAR"].join("")}\n`);
  }
  if (mode === "wander") writeFileSync(join(cwd, "sonar-project.properties"), "sonar.sources=.\n");
  finish(`wrote tests in ${mode} mode`);
}

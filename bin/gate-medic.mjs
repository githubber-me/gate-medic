#!/usr/bin/env node
// gate-medic run     start (or resume) the night shift
// gate-medic report  rewrite the morning report from the saved state and log
import { join } from "node:path";
import { loadConfig, missingSettings } from "../src/config.mjs";
import { createCrew } from "../src/crew.mjs";
import { writeReport } from "../src/report.mjs";
import { readJson } from "../src/store.mjs";

const config = loadConfig();
const command = process.argv[2] ?? "run";
if (command === "report") {
  console.log(writeReport({ config, state: readJson(join(config.home, "state.json"), { results: {}, queue: [] }) }));
} else if (command === "run") {
  const missing = missingSettings(config);
  if (missing.length > 0) {
    console.error(`Set these environment variables first: ${missing.join(", ")}`);
    process.exit(2);
  }
  await createCrew({ config }).start();
} else {
  console.error("Usage: gate-medic run | report");
  process.exit(2);
}

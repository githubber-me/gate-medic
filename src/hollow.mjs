// The hollow-out check: a test only counts if it fails once the code it tests is emptied.
// For every source module a new test imports, the crew swaps in a stub whose exports return nothing,
// runs the test, and expects it to fail. The original file is restored afterwards, and a backup on
// disk lets a restarted crew restore it if the process died in between.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readJson, removeFile, writeJson } from "./store.mjs";

const IMPORT = /(?:from\s+|import\s*\(?\s*|require\(\s*)["']([^"']+)["']/g;

export function importedSources(testFile, workdir, sourcePaths) {
  const text = readFileSync(join(workdir, testFile), "utf8");
  const found = new Set();
  for (const match of text.matchAll(IMPORT)) {
    if (!match[1].startsWith(".")) continue;
    const target = relative(workdir, resolve(workdir, dirname(testFile), match[1]));
    if (sourcePaths.some((prefix) => target.startsWith(prefix)) && existsSync(join(workdir, target))) found.add(target);
  }
  return [...found];
}

export function stubFor(exportNames) {
  const lines = ["// hollow stub written by gate-medic; restored after the check"];
  for (const name of exportNames) {
    lines.push(name === "default" ? "export default function hollow() {}" : `export function ${name}() {}`);
  }
  return `${lines.join("\n")}\n`;
}

export function restorePendingHollow(home) {
  const backupFile = join(home, "hollow-backup.json");
  const backup = readJson(backupFile, null);
  if (!backup) return false;
  writeFileSync(backup.path, backup.content);
  removeFile(backupFile);
  return true;
}

// runIn(command, args) runs inside the working clone. Returns one result per (test, source) pair.
export async function hollowCheck({ testFiles, workdir, home, sourcePaths, testRunner, runIn }) {
  const results = [];
  const backupFile = join(home, "hollow-backup.json");
  for (const testFile of testFiles) {
    const sources = importedSources(testFile, workdir, sourcePaths);
    if (sources.length === 0) {
      results.push({ testFile, source: null, caught: false, note: "imports no source module" });
      continue;
    }
    for (const source of sources) {
      const path = join(workdir, source);
      const listing = await runIn(process.execPath, ["-e", `import(${JSON.stringify(pathToFileURL(path).href)}).then((m) => console.log(JSON.stringify(Object.keys(m))))`]);
      let names;
      try {
        names = JSON.parse(listing.stdout.trim().split("\n").pop());
      } catch {
        results.push({ testFile, source, caught: false, note: "could not list the module's exports" });
        continue;
      }
      const original = readFileSync(path, "utf8");
      writeJson(backupFile, { path, content: original });
      try {
        writeFileSync(path, stubFor(names));
        const outcome = await runIn(testRunner[0], [...testRunner.slice(1), testFile]);
        results.push({ testFile, source, caught: outcome.code !== 0, note: outcome.code !== 0 ? "test failed on the hollow module, as it should" : "test still passed on a hollow module" });
      } finally {
        writeFileSync(path, original);
        removeFile(backupFile);
      }
    }
  }
  return results;
}

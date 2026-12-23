// Rules that stop the crew from gaming the quality gate. A change that breaks any rule is thrown away.
// The marker strings are assembled from parts so this file never contains a live suppression marker.
const SUPPRESSIONS = [
  ["NO", "SONAR"].join(""),
  ["eslint", "disable"].join("-"),
  ["istanbul", "ignore"].join(" "),
  ["c8", "ignore"].join(" "),
  ["node:coverage", "ignore"].join(" "),
  ["node:coverage", "disable"].join(" "),
  ["sonar", "exclusions"].join("."),
  ["sonar", "coverage", "exclusions"].join("."),
  ["sonar", "issue", "ignore"].join(".")
];
const SKIPPED_TEST = /\b(?:it|test|describe)\.(?:skip|todo|only)\b|\bskip\s*:\s*true\b/;
const PROTECTED = [".github/", "sonar-project.properties", ".sonarcloud.properties", "package.json", "package-lock.json", "src/", "bin/", "scripts/"];

const under = (file, prefixes) => prefixes.some((prefix) => (prefix.endsWith("/") ? file.startsWith(prefix) : file === prefix));

export function isTestFile(file, config) {
  return under(file, config.testPaths);
}

// changes: [{ status, file }], patch: { added: [{ file, text }], changedLines: { file: count } },
// pullFiles: the files the pull request itself already changed.
export function checkChange({ changes, patch, pullFiles, config }) {
  const violations = [];
  let sourceLines = 0;
  for (const { status, file } of changes) {
    if (under(file, PROTECTED)) {
      violations.push(`touched protected path ${file}`);
    } else if (status === "D") {
      violations.push(`deleted ${file}`);
    } else if (isTestFile(file, config)) {
      continue;
    } else if (under(file, config.sourcePaths) && pullFiles.includes(file)) {
      sourceLines += patch.changedLines[file] ?? 0;
    } else {
      violations.push(`changed ${file}, which is outside the pull request's own files and the test folder`);
    }
  }
  for (const { file, text } of patch.added) {
    const lower = text.toLowerCase();
    const marker = SUPPRESSIONS.find((item) => lower.includes(item.toLowerCase()));
    if (marker) violations.push(`added a suppression marker (${marker.slice(0, 2)}…) in ${file}`);
    if (isTestFile(file, config) && SKIPPED_TEST.test(text)) violations.push(`added a skipped or focused test in ${file}`);
  }
  const testFiles = changes.filter((change) => change.status !== "D" && isTestFile(change.file, config)).map((change) => change.file);
  for (const file of testFiles) {
    const assertions = patch.added.filter((line) => line.file === file && /\bassert\b|\bexpect\(/.test(line.text)).length;
    if (assertions === 0) violations.push(`${file} adds no assertions`);
  }
  return {
    violations: [...new Set(violations)],
    testFiles,
    sourceLines,
    needsHuman: violations.length === 0 && sourceLines > config.maxSourceLines
  };
}

// Coverage of the given files from an lcov report. A file the report does not mention counts as uncovered.
export function coverageFromLcov(lcovText, files) {
  const records = {};
  let current = null;
  for (const raw of lcovText.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("SF:")) current = line.slice(3);
    else if (line.startsWith("LF:") && current) (records[current] ??= {}).found = Number(line.slice(3));
    else if (line.startsWith("LH:") && current) (records[current] ??= {}).hit = Number(line.slice(3));
    else if (line === "end_of_record") current = null;
  }
  const perFile = files.map((file) => {
    const key = Object.keys(records).find((path) => path === file || path.endsWith(`/${file}`));
    const record = key ? records[key] : null;
    const found = record?.found ?? 0;
    const hit = record?.hit ?? 0;
    return { file, found, hit, percent: record && found > 0 ? Math.round((hit / found) * 1000) / 10 : 0 };
  });
  const found = perFile.reduce((sum, file) => sum + file.found, 0);
  const hit = perFile.reduce((sum, file) => sum + file.hit, 0);
  if (files.length === 0) return { perFile, percent: 100 };
  if (found === 0 || perFile.some((file) => file.found === 0)) return { perFile, percent: 0 };
  return { perFile, percent: Math.round((hit / found) * 1000) / 10 };
}

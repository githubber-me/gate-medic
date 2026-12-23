// The run log: one timestamped JSON line per event, plus a readable line on the console.
import { join } from "node:path";
import { appendLine } from "./store.mjs";

export function createLog({ home, now = () => new Date(), print = console.log }) {
  const file = join(home, "run-log.jsonl");
  const write = (role, action, detail = {}) => {
    const entry = { ts: now().toISOString(), role, action, ...detail };
    appendLine(file, entry);
    const pr = detail.pr === undefined ? "" : ` PR#${detail.pr}`;
    const note = detail.note ? ` | ${detail.note}` : "";
    print(`${entry.ts} | ${role.padEnd(10)} |${pr} ${action}${note}`);
    return entry;
  };
  return { file, write };
}

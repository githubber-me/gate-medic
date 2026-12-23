// Run a command without a shell, capture its output, and kill its whole process group on timeout.
import { spawn } from "node:child_process";

// A child must not inherit the test runner's marker: with it, a nested `node --test` reports success
// even when its tests fail.
function cleanEnv(env) {
  const copy = { ...env };
  delete copy.NODE_TEST_CONTEXT;
  return copy;
}

export function run(command, args = [], { cwd, env, timeoutMs = 120_000, input } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(command, args, { cwd, env: cleanEnv(env ?? process.env), detached: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolveRun({ code: 127, stdout, stderr: `${stderr}${error.message}`, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ code: code ?? 137, stdout, stderr, timedOut });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

export async function mustRun(command, args, options) {
  const result = await run(command, args, options);
  if (result.code !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 400)}`);
  }
  return result.stdout.trim();
}

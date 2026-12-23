// Tirion, Sonar's coding agent, run headless. Every code change the crew makes goes through here.
// It is also exposed as an Omega model provider, so the Surgeon agent in the workflow is Tirion itself.
import { run } from "./exec.mjs";

export const NO_OP = "NO-OP";

export function parseResult(stdout) {
  const text = stdout.trim();
  try {
    return JSON.parse(text);
  } catch {
    const start = text.lastIndexOf("\n{");
    if (start >= 0) {
      try {
        return JSON.parse(text.slice(start + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export async function runTirion({ prompt, cwd, config, exec = run }) {
  const args = ["--prompt", prompt, "--cd", cwd, "--timeout", String(config.tirionTimeoutSec), ...config.tirionArgs];
  const started = Date.now();
  const result = await exec(config.tirionBin, args, { cwd, timeoutMs: (config.tirionTimeoutSec + 30) * 1000 });
  const parsed = parseResult(result.stdout);
  return {
    ok: result.code === 0,
    code: result.code,
    retryable: result.code === 75,
    timedOut: result.timedOut || result.code === 143,
    finalText: parsed?.final_text ?? result.stdout.trim().slice(-600),
    sessionId: parsed?.session_id ?? null,
    stderr: result.stderr.trim().slice(-300),
    seconds: Math.round((Date.now() - started) / 1000)
  };
}

const textOf = (content) => (typeof content === "string" ? content : content.filter((part) => part.type === "text").map((part) => part.text).join("\n"));

// hooks: { beforeRun(), onCall(result), sleep(ms) }
export function createTirionProvider({ config, cwd, hooks = {}, exec = run }) {
  const sleep = hooks.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  return {
    id: "tirion:headless",
    supports: ["text"],
    async generate(argument) {
      const request = argument.request ?? argument;
      const system = request.messages.filter((message) => message.role === "system").map((message) => textOf(message.content)).join("\n\n");
      const task = textOf(request.messages.findLast((message) => message.role === "user").content);
      const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      if (task.trimStart().startsWith(NO_OP)) return { content: "Nothing to fix.", toolCalls: [], usage };
      let result;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await hooks.beforeRun?.();
        result = await runTirion({ prompt: `${system}\n\n${task}`.trim(), cwd, config, exec });
        await hooks.onCall?.({ ...result, attempt });
        if (!result.retryable) break;
        await sleep(config.backoffBaseMs * attempt);
      }
      const summary = result.ok ? result.finalText : `TIRION DID NOT FINISH (exit ${result.code}${result.timedOut ? ", timed out" : ""}): ${result.stderr || result.finalText}`;
      return { content: summary.slice(0, 2000), toolCalls: [], usage };
    }
  };
}

// Git operations on the crew's own working clone. The crew never force-pushes and never touches main.
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { mustRun, run } from "./exec.mjs";

export function createGit({ workdir, repoUrl }) {
  const git = (...args) => mustRun("git", args, { cwd: workdir, timeoutMs: 180_000 });

  async function ensureClone() {
    if (existsSync(join(workdir, ".git"))) return;
    mkdirSync(dirname(workdir), { recursive: true });
    await mustRun("git", ["clone", "--quiet", repoUrl, workdir], { timeoutMs: 300_000 });
    await git("config", "user.name", "gate-medic");
    await git("config", "user.email", "gate-medic@users.noreply.github.com");
  }

  // Check the pull request branch out fresh from the remote and return the commit it starts from.
  async function checkoutPull(number, headRef) {
    await ensureClone();
    await git("fetch", "--quiet", "origin", `+refs/heads/${headRef}:refs/remotes/origin/${headRef}`);
    await git("checkout", "--quiet", "-B", `medic/pr-${number}`, `origin/${headRef}`);
    await git("clean", "-fdq");
    return git("rev-parse", "HEAD");
  }

  const discardUncommitted = async () => {
    await git("reset", "--quiet", "--hard", "HEAD");
    await git("clean", "-fdq");
  };

  const resetTo = async (sha) => {
    await git("reset", "--quiet", "--hard", sha);
    await git("clean", "-fdq");
  };

  // Stage everything and list what differs from the base commit: [{ status, file }].
  async function stagedChanges(baseSha) {
    await git("add", "-A");
    const out = await git("diff", "--cached", "--name-status", "--no-renames", baseSha);
    return out.split("\n").filter(Boolean).map((line) => {
      const [status, ...rest] = line.split("\t");
      return { status, file: rest.join("\t") };
    });
  }

  // Added lines per file, and a count of changed lines, against the base commit.
  async function stagedPatch(baseSha) {
    const out = await git("diff", "--cached", "--unified=0", "--no-renames", baseSha);
    const added = [];
    const changedLines = {};
    let file = null;
    for (const line of out.split("\n")) {
      if (line.startsWith("+++ ")) {
        file = line.slice(4).replace(/^b\//, "");
      } else if (line.startsWith("--- ")) {
        if (line !== "--- /dev/null") file = line.slice(4).replace(/^a\//, "");
      } else if (file && (line.startsWith("+") || line.startsWith("-"))) {
        changedLines[file] = (changedLines[file] ?? 0) + 1;
        if (line.startsWith("+")) added.push({ file, text: line.slice(1) });
      }
    }
    return { added, changedLines };
  }

  async function commit(message) {
    const status = await git("status", "--porcelain");
    if (status) await git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  }

  const head = () => git("rev-parse", "HEAD");

  async function remoteHead(headRef) {
    const out = await git("ls-remote", "origin", `refs/heads/${headRef}`);
    return out.split(/\s+/)[0] || null;
  }

  // A plain push: it fails rather than overwrites if the remote branch moved.
  const push = (headRef) => git("push", "--quiet", "origin", `HEAD:refs/heads/${headRef}`);

  const runIn = (command, args, options = {}) => run(command, args, { cwd: workdir, ...options });

  return { ensureClone, checkoutPull, discardUncommitted, resetTo, stagedChanges, stagedPatch, commit, head, remoteHead, push, runIn, workdir };
}

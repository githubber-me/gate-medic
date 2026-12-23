# Gate Medic

An overnight crew of agents that takes every open pull request whose SonarQube quality gate is red,
fixes exactly the conditions that failed, and marks the pull request ready only when the gate turns
green. It uses **Tirion** (Sonar's coding agent), **SonarQube Cloud** and **Omega** (Future AGI's
agent framework).

The chore: a pull request sits red because new code has no tests or a few new issues. Someone has to
read the gate, write the tests, push, wait for analysis and check again. Gate Medic does that loop
all night and leaves a morning report.

## The crew

One Omega workflow runs per pull request round. Each step hands its result to the next, and Omega
writes a checkpoint to disk after every step.

| Step | Role | What it does |
|---|---|---|
| `triage` | Triage | Reads the failed gate conditions, open issues and uncovered files from SonarQube and writes a brief |
| `prepare` | Orderly | Checks the pull request branch out into the crew's own clone |
| `surgeon` | Surgeon | An Omega agent whose model is Tirion, run headless. It makes every code change the crew makes |
| `examine` | Examiner | Guardrails, tests run twice, hollow-out check, local coverage. Commits only if all pass |
| `push` | Porter | Plain push to the pull request branch. Never forces, stops if the branch moved |
| `await_gate` | Gatekeeper | Waits until SonarQube has analysed that exact commit, then reads the gate |
| `decide` | Gatekeeper | Green: comment, label, merge if the change was tests only. Red: another round, or park for a human |

A Dispatcher keeps the durable queue, and a Scribe writes `MORNING_REPORT.md` after every pull request.

## How Tirion, SonarQube and Omega work together

- SonarQube's gate is the work order: the brief Tirion receives is built from the failed conditions.
- Tirion is the only thing that edits code during a run. It is plugged into Omega as the Surgeon
  agent's model.
- SonarQube is the referee: nothing is labelled green or merged until it has analysed the pushed
  commit and the gate reads OK.

## Guardrails

- **No gaming the gate.** A change is thrown away if it adds a suppression comment, a skipped test,
  a coverage or analysis exclusion, or touches CI, SonarQube or package configuration, or any file
  outside the test folder and the pull request's own files.
- **Hollow-out check.** Every new test is run against an emptied copy of the module it tests and
  must fail. A test that still passes is rejected.
- **Small source changes only.** A source change above 40 lines is parked for a human.
- **Hotspots stay human.** The crew never changes a security hotspot's status.
- **Main is never pushed to.** The crew only pushes to pull request branches, without force.
- **It says what it refused.** Rejections and parked pull requests are in the morning report.

## Crash and resume (the pull-the-plug test)

State lives in `.medic/`: `state.json` (queue, item in progress, results), `checkpoint.json` (the
Omega checkpoint), `charts/` (per pull request facts) and `run-log.jsonl` (the timestamped log).
Kill the process at any point and start it again: it logs `RESUMED from checkpoint`, lists the steps
it will not repeat, and continues. The push step checks the remote first, so a commit is not pushed
twice. `test/medic/crew.test.mjs` exercises this with a real `SIGKILL`, using a stand-in for the
Tirion CLI.

## Run it

Needs Node 22.18 or later, git with push access to the repository, and the Tirion CLI logged in.

```bash
npm ci
cp .env.example .env        # fill it in, then: set -a; . ./.env; set +a
npm test                    # no network or logins needed
npm start                   # the night shift; stop with Ctrl+C or by creating .medic/STOP
npm run report              # rewrite .medic/MORNING_REPORT.md
```

A pull request is only touched if it carries the `gate-medic` label.

Main settings (environment variables): `MEDIC_MAX_ROUNDS` (2), `MEDIC_AUTO_MERGE` (true),
`MEDIC_MAX_SOURCE_LINES` (40), `MEDIC_MIN_LOCAL_COVERAGE` (85), `MEDIC_MAX_TIRION_CALLS` (120),
`TIRION_TIMEOUT_SEC` (480), `TIRION_ARGS`, `MEDIC_GATE_TIMEOUT_MS` (10 minutes).

## Where the pull requests come from

`scripts/seed-prs.mjs` opens the pull requests the crew works on. It imports the MIT-licensed
[just](https://github.com/angus-c/just) utility library into `lib/`, two modules per pull request,
source only, so each one arrives with untested new code and a red gate. These pull requests are a
prepared workload, not organic ones from a team.

## What has and has not been verified

- Verified by the automated tests: the workflow, guardrails, hollow-out check, crash and resume,
  and the morning report, against a real git remote with stand-ins for GitHub, SonarQube and Tirion.
- Checked against a public SonarQube Cloud project: the pull request analysis and quality gate
  calls in `src/sonar.mjs` return the fields the crew reads. The issue and uncovered-file calls
  answered without error but with no data, so their parsing is unconfirmed.
- Not yet verified: the Tirion command-line flags in `src/config.mjs`, and a full run against a
  live repository. Check both before a long run.

## How this was built

<!-- Keep this section accurate. The hackathon rules require every AI tool to be listed. -->

- **Claude Code** wrote the initial version of the crew (`src/`, `bin/`, `scripts/`) and its tests.
- **Tirion**: TODO, describe exactly what was built or fixed with Tirion (for example the SonarQube
  issues it fixed in this code, with commit links). At run time Tirion makes every code change.
- **Omega 1.9.0**: workflow runner, checkpoints and the agent step.
- **SonarQube Cloud**: analysis and quality gate on every push and pull request.

## Licence

MIT. `lib/` contains code from just, also MIT (see `lib/LICENSE-just`).

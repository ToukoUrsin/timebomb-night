# Time Bomb Night

A night shift of AI agents that moves the clock forward on real open-source test suites, finds what will break on a future date, has Tirion fix it, and merges a fix in our fork only when the tests pass at every date and the SonarQube quality gate passes.

## Why

On 1 January 2022, on-premises Microsoft Exchange servers stopped delivering email because a date value, 2201010001, no longer fit the variable that held it ([Microsoft Exchange Team blog, "Email Stuck in Exchange On-premises Transport Queues"](https://techcommunity.microsoft.com/blog/exchange/email-stuck-in-exchange-on-premises-transport-queues/3049447)). The same kind of bug sits in test suites and code today, for example a test certificate that expires or a date written without a year. It stays quiet and goes off on a date nobody wrote down. This crew moves the clock forward on real test suites to find these bugs before that date, and fixes them in plain code.

## What happened

- **Night 1.** The first run went through Helsinki's longest night, 21-22 Dec 2026 (13:13-07:24 UTC), on the 39 real open-source repos in `fleet.json`.
- **It crashed twice and kept going.** The disk filled up at 17:13, and the crew ran out of memory at 19:46 on jshttp/cookie's 63,752 tests. Each time, the watchman and the checkpoints let it go on from the last saved step.
- **Real time bombs it found:**
  - PKI.js test certificates that expire on 2027-01-01;
  - NIST PKITS fixtures that expire in 2030;
  - dateutil's `parse("7-4-76")`, which flips from 1976 to 2076 on 2027-01-01;
  - bombs in croner and tough-cookie.
- **False alarms it raised:** expressjs/session failed only under the Node Date offset. croniter failed at any future date, so the failure was not tied to one date.
- **It merged nothing that night.** The gate had bugs:
  - failures that were already there at later dates blocked correct fixes;
  - Python test ids did not match;
  - coverage on forks failed the gate.

  We fixed these with Tirion during the day.
- **Run 2.** The second run started on 22 Dec at 07:26 UTC. It was redeployed at 08:11 and 08:36 for gate fixes. After that nobody touched it until 23 Dec 06:15 UTC. It merged its first fixes at 08:39 and 08:43 UTC: [ToukoUrsin/PKI.js#2](https://github.com/ToukoUrsin/PKI.js/pull/2) and [ToukoUrsin/PKI.js#3](https://github.com/ToukoUrsin/PKI.js/pull/3). Each passed the SonarQube Cloud pull-request quality gate before it was merged.

<!-- numbers:start -->
The numbers appear here after the first real night (`npm run numbers`).
<!-- numbers:end -->

## How it works

Each repo is one Omega workflow (`defineWorkflow` in `src/crew.ts`), with one step per crew role:

| Role | What it does | Kind |
| --- | --- | --- |
| Scout | Reads `fleet.json` and our fork's SonarQube issues about dates and time, and puts the riskiest repos and test files first. | agent step |
| Time Traveller | Clones and installs with the real clock. Runs the suite today and at 2027-01-01, the 2027 European DST switch, 2028-02-29 and 2038-01-19. A test that passes today and fails at a future date in 2 runs out of 2 is a time bomb. | tool step (code) |
| Bisector | Finds the first day each bomb fails, by binary search. | tool step (code) |
| Diagnoser | Reads the failing test, its output and the source, and writes a short diagnosis. | agent step (LLM) |
| Fixer = Tirion | Fixes the bomb in a git worktree on branch `timebomb/<repo>/<test>`. | tool step running Tirion |
| Gatekeeper | Decides what merges (see below). | tool step (code, no LLM) |
| Reporter | At the deadline, writes `runs/morning-report.md` and `runs/report.json` from the ledger. It may not claim a number the ledger does not hold. | LLM call + code |

**Clocks.** Node suites move JavaScript's `Date` with a preloaded offset (`src/clock-shim/date-offset.mjs`). This is fast, but it moves only `Date`. So before a Node finding counts, it runs again at the same date under libfaketime. If it passes there, it is dismissed and listed in the report. All other suites run under libfaketime (`src/clock.ts`).

**The Gatekeeper** is plain code (`src/gatekeeper.ts`, `src/policy.ts`, `src/solve.ts`). A fix merges only if all of these hold:

1. The whole suite has no new failures today and at every future date. Failures that were there before the fix are listed, but they do not block it.
2. The fix policy passes. It refuses a diff that freezes or mocks the clock, only moves a date further into the future, skips or weakens tests, touches files outside the source and test folders, or silences SonarQube (NOSONAR, exclusions, `sonar-project.properties`). Every refusal names the rule and the line.
3. A flaky guard runs unrelated failures again, so a test that fails at random does not block a fix.
4. A speed check makes sure the fix has not made the suite much slower.
5. The change goes to a pull request **on our fork only**, never upstream.
6. The pull request's SonarQube quality gate is OK. If the gate fails or reports new issues, the solve loop gives them back to Tirion (rule, file, line, message). Tirion fixes them in the same worktree, and the new commit goes through every check again. There are at most 2 of these rounds.

When all of these hold, the fix is squash-merged in our fork. Other failures go back to the Fixer once. If the fix fails again, the Gatekeeper refuses it and records why.

## Tirion and SonarQube

**At build time.** Tirion wrote this repo, one session per step. The session prompts are in the git history. Tirion also fixed SonarQube Cloud issues on this repo through the SonarQube MCP server. The project is `toukoursin_timebomb-night`; its settings are in `sonar-project.properties` and its CI in `.github/workflows/sonarcloud.yml`.

**At run time.**

- Tirion runs headless (`tirion --prompt ... --format result-json`) as an Omega command worker (`src/tirion.ts`). It runs as its own unprivileged user and holds no secrets.
- It reaches the model through a local shim. It reaches Sonar's SonarQube MCP server through a local proxy (`/mcp/sonarqube` in `src/server.ts`) that adds the token.
- Before it edits, Tirion reads the fork's open SonarQube issues. After it edits, it checks the files it changed.
- The pull-request quality gate and the solve loop (`src/solve.ts`) decide what merges.

We do not use SonarQube Vortex, because it needs a paid plan.

## Omega

We use @future-agi/omega-core, @future-agi/omega-sdk and @future-agi/omega-memory:

- `defineWorkflow` with `toolStep` and `agentStep`, one workflow per repo (`src/crew.ts`).
- A checkpoint after every step, at `state/<repo>.checkpoint.json`. It is written to a temporary file, then renamed (`src/ledger.ts`).
- A durable journal for each step. On restart, step claims left by a killed process are released (`releaseStaleClaims` in `src/crew.ts`).
- Durable units in a ledger: install, suite run at a date, confirmation run, bisect probe, gate run and SonarQube round. A resume reads finished units back and does not run them again. Forks, branches, pull requests and merges are keyed and checked first, so a resume never opens a second pull request or merges twice.
- `runner.resume` from the saved checkpoint.
- `CommandSubagentRunner` + `LocalSandbox` to run Tirion (`src/tirion.ts`).
- `chatCompletionsModel` for the agents. Every model call has a fallback, so a model error does not stop the night.

## Pull the plug yourself

`npm run try` runs a 10-minute night on `examples/bomb-repo`, a tiny repo with a time bomb in it. Without `OMEGA_BASE_URL` the agents talk to a local fake model, so you need no keys. It is a Node suite, so you do not need libfaketime.

```sh
npm install
npm run try                  # kill -9 it (or Ctrl+C) at any moment
npm run try                  # it picks up from the last saved step
npm run try -- --chaos 2     # let the watchman kill it twice
npm run try -- --fresh       # start over
```

What you should see:

- The log prints `system process stopped` and then `system picked up again from step N of 7`.
- Claims left by the killed process are released, and finished steps do not run again.
- `DATA_DIR=.try node src/cli.ts replay-check` passes: no finished step was repeated.

The log, `events.jsonl` and the morning report are in `.try/runs/`.

## Run logs

`runs/` holds the real runs. Each run has these files:

- `night-<date>.log`: one timestamped line per step, with every `process stopped` / `picked up again` pair.
- `events.jsonl`: the same lines as JSON.
- `morning-report.md`: what was found, fixed, refused and dismissed, and what went wrong.
- `report.json`: the same report as data.

The runs:

- `runs/night-1/` is 21-22 Dec 2026. It is one log in three parts:
  - part 1, 13:13-17:15 UTC, ends when the disk is full;
  - part 2, 18:43-19:46 UTC, ends with the out-of-memory crash;
  - part 3, 20:46-07:24 UTC.
- `runs/run-2/` runs from 22 Dec 07:26 UTC to 23 Dec 06:15 UTC.

The stretch of at least 6 hours with nobody touching the crew is the 22-23 Dec run from 08:36 UTC, after the last redeploy. Night 1's 20:46-07:24 segment also ran untouched.

## Honest limits

- **False alarms.** The Node Date offset moves only `Date`, so it can make a test fail that would not fail for real (expressjs/session). So every Node finding is checked under libfaketime, and the ones that pass there are listed as dismissed. Some tests fail at any future date, not from one date on (croniter). These are clock-sensitive tests, not bombs, and the gate dismisses them.
- **Repos that could not be set up.** Their suites did not pass today in our container, so there was nothing to compare against. Some examples:
  - a build step was missing (commenthol/date-holidays);
  - the suite needed services or private configuration, such as MongoDB and Redis (zone-eu/wildduck, eshaham/israeli-bank-scrapers);
  - pytest could not collect the tests (vacanza/holidays, workalendar/workalendar);
  - we could find no test setup (sassanix/Warracker).

  The morning report lists each one with the reason.
- **Coverage on forks.** SonarQube Cloud's coverage condition failed on our forks because no coverage was sent. Now test files are classified as tests, and real coverage is collected (c8, jest, coverage.py) when a fix changes source code (`src/coverage.ts`). A gate that fails only on coverage does not start a solve loop.
- **What the clock cannot reach.** Code that does not read the time through libc can hide a bomb from libfaketime, for example a static binary or a network time source.
- **Capacity.** One machine with a small shared CPU. Fixes are capped per repo per night (`MAX_FIXES_PER_REPO`, nearest bombs first). The other bombs are reported as found, not fixed.
- **What went wrong.** Read the "what went wrong" section of each morning report: crashes, timeouts, install failures and refusals. These are known limits of these runs.

## Safety

- Other people's code (installs and test suites) runs as an unprivileged user, `runner`, with no keys.
- Tirion runs as another unprivileged user, `night`, with no keys.
- Pull requests and merges happen only on our own forks.

## Models and AI tools

- **At run time,** Tirion and the Omega agents used gpt-6-luna (OpenAI) through an OpenAI-compatible relay.
- **At build time,** Tirion ran on Claude Opus 5.5.
- **Claude Code** (Anthropic) wrote the specs and the prompts given to Tirion, ran the tests in sandboxes and deployed. A few one-line edits to test expectations and config were made outside Tirion.

## Run it

You need:

- Node 22.18 or newer, libfaketime and git;
- the `gh` CLI and `sonar-scanner`, for pull requests and analysis.

Copy `.env.example` to `.env` and fill it in. It lists every variable: `OMEGA_BASE_URL`, `OMEGA_API_KEY`, `OMEGA_MODEL`, `SONAR_TOKEN`, `GITHUB_TOKEN`, `RELAY_BASE_URL`, `RELAY_KEY`, `NIGHT_FROM`, `NIGHT_UNTIL`, `NIGHT_CHAOS`, `DATA_DIR`, `MAX_FIXES_PER_REPO`, `CLOCK_MODE` and the timeouts.

```sh
npm install
npm test
node src/cli.ts night --fleet fleet.json --until 2026-12-22T07:24:00Z [--chaos N]
node src/cli.ts status        # where every repo stands
node src/cli.ts report        # write the morning report now
node src/cli.ts replay-check  # fail if a finished step was repeated
node src/cli.ts regate [--repo owner/name]       # gate saved fixes again (Tirion is not run)
node src/cli.ts retry-failed --fleet fleet.json  # retry repos that failed on infrastructure
npm run numbers               # fill the numbers block above
```

After any crash, run the same `night` command again and it resumes.

**Fly.** The image (`Dockerfile`) starts `scripts/start.sh`. It serves the status page and runs the night under the watchman between `NIGHT_FROM` and `NIGHT_UNTIL`. `fly.toml` keeps state on the volume `night_data`, mounted at `/data`. Set the keys with `fly secrets set` and deploy with `fly deploy`.

Licence: MIT (`LICENSE`). Built by Touko Ursin.

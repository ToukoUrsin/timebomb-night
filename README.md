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
- **Run 2.** The second run started on 22 Dec at 07:26 UTC and ran to 23 Dec 06:15 UTC. I redeployed it four times on 22 Dec (08:11, 08:36, 11:13 and 13:55 UTC) to fix the gate, the report and repo setup; each time it resumed from the ledger. After 13:55 nobody touched it for 16 hours. It merged five fixes, each through the SonarQube Cloud pull-request quality gate, all on our own forks:
  - [ToukoUrsin/PKI.js#2](https://github.com/ToukoUrsin/PKI.js/pull/2) (08:39): test certificates now valid relative to today instead of expiring on 2027-01-01;
  - [ToukoUrsin/PKI.js#3](https://github.com/ToukoUrsin/PKI.js/pull/3) (08:43): the NIST PKITS fixtures are checked at their historical validation date;
  - [ToukoUrsin/croner#1](https://github.com/ToukoUrsin/croner/pull/1) (08:54): the New Year tests no longer depend on the moment they run;
  - [ToukoUrsin/dateutil#1](https://github.com/ToukoUrsin/dateutil/pull/1) (09:07): the two-digit-year test pins the year it assumes;
  - [ToukoUrsin/tough-cookie#1](https://github.com/ToukoUrsin/tough-cookie/pull/1) (11:16): a leap-day date test.

<!-- numbers:start -->
- The runs covered 2026-12-21T13:13 to 2026-12-23T06:15 UTC in two runs with developer redeploys between segments; the longest stretch nobody touched is listed under Run logs below.
- Repos checked: 39. Repos whose suite cannot run here: 6.
- Time bombs found: 6, in 5 repos (confirmed under libfaketime or found under it).

| Repo | Group | First failing date | Days of warning | Reproduce under libfaketime |
| --- | --- | --- | --- | --- |
| PeculiarVentures/PKI.js | src/CertificateChainValidationEngine.constraints.spec.ts@2027-01-01 | 2027-01-01 | 10 | `LD_PRELOAD="/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1" FAKETIME="@2027-01-01 00:00:05" DONT_FAKE_MONOTONIC="1" FAKETIME_DONT_RESET="1" TZ="UTC" npm test --silent -- --maxWorkers=2 --reporter=json --outputFile=../.timebomb-results.json 'src/CertificateChainValidationEngine.constraints.spec.ts'` |
| PeculiarVentures/PKI.js | src/CertificateChainValidationEngine.pkits.spec.ts@2038-01-19 | 2030-12-31 | 1470 | `LD_PRELOAD="/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1" FAKETIME="@2038-01-19 03:14:10" DONT_FAKE_MONOTONIC="1" FAKETIME_DONT_RESET="1" TZ="UTC" npm test --silent -- --maxWorkers=2 --reporter=json --outputFile=../.timebomb-results.json 'src/CertificateChainValidationEngine.constraints.spec.ts' 'src/CertificateChainValidationEngine.pkits.spec.ts'` |
| Hexagon/croner | npm test@2027-01-01 | 2027-01-01 | 10 | `LD_PRELOAD="/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1" FAKETIME="@2027-01-01 00:00:05" DONT_FAKE_MONOTONIC="1" FAKETIME_DONT_RESET="1" TZ="UTC" npm test` |
| dateutil/dateutil | tests.test_parser@2027-01-01 | 2027-01-01 | 10 | found under libfaketime |
| salesforce/tough-cookie | lib/__tests__/ietf.spec.ts@2028-02-29 | 2027-04-19 | 117 | `LD_PRELOAD="/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1" FAKETIME="@2028-02-29 12:00:00" DONT_FAKE_MONOTONIC="1" FAKETIME_DONT_RESET="1" TZ="UTC" npm test --silent -- --maxWorkers=2 --reporter=json --outputFile=../.timebomb-results.json 'lib/__tests__/ietf.spec.ts'` |
| workalendar/workalendar | workalendar.tests.test_asia.SingaporeTest@2038-01-19 | 2031-01-01 | 1470 | found under libfaketime |

- False alarms dismissed (not time bombs): 4 (2 clock-shim artifacts, 2 clock-sensitive).

| Repo | Test file | Dates checked | Why | libfaketime command |
| --- | --- | --- | --- | --- |
| pallets-eco/croniter | src.croniter.tests.test_croniter.CroniterTest | 2026-12-23 | clock-sensitive: fails at any date after today, not a dated bomb | `LD_PRELOAD="/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1" FAKETIME="@2026-12-23 07:41:39" DONT_FAKE_MONOTONIC="1" FAKETIME_DONT_RESET="1" TZ="UTC" PYTHONPATH=src PYTHONDONTWRITEBYTECODE=1 '/data/work/venvs/pallets-eco_croniter/bin/python' -m pytest -p no:cacheprovider -q --junitxml=../.timebomb-results.xml 'src/croniter/tests/test_croniter.py'` |
| commenthol/date-holidays | the suite | 2026-12-23 | clock-sensitive: fails at any date after today, not a dated bomb | `LD_PRELOAD="/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1" FAKETIME="@2026-12-23 11:36:25" DONT_FAKE_MONOTONIC="1" FAKETIME_DONT_RESET="1" TZ="UTC" npm test` |
| expressjs/session | test/session.js | 2027-01-01, 2027-03-28, 2028-02-29, 2038-01-19 | failed only under the Node Date offset; passed under libfaketime | `LD_PRELOAD="/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1" FAKETIME="@2027-01-01 00:00:05" DONT_FAKE_MONOTONIC="1" FAKETIME_DONT_RESET="1" TZ="UTC" npx --no-install mocha --require test/support/env --check-leaks --no-exit --reporter spec test/ --reporter json 'test/session.js'` |
| PeculiarVentures/x509 | src/parse_options.spec.ts | 2038-01-19 | failed only under the Node Date offset; passed under libfaketime | `LD_PRELOAD="/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1" FAKETIME="@2038-01-19 03:14:10" DONT_FAKE_MONOTONIC="1" FAKETIME_DONT_RESET="1" TZ="UTC" npm test --silent -- --maxWorkers=2 --reporter=json --outputFile=../.timebomb-results.json 'src/parse_options.spec.ts'` |

- Fixes merged with the SonarQube quality gate OK: 5. Fixes refused: 1.

| Repo | Group | Pull request |
| --- | --- | --- |
| PeculiarVentures/PKI.js | src/CertificateChainValidationEngine.constraints.spec.ts@2027-01-01 | https://github.com/ToukoUrsin/PKI.js/pull/2 |
| PeculiarVentures/PKI.js | src/CertificateChainValidationEngine.pkits.spec.ts@2038-01-19 | https://github.com/ToukoUrsin/PKI.js/pull/3 |
| Hexagon/croner | npm test@2027-01-01 | https://github.com/ToukoUrsin/croner/pull/1 |
| dateutil/dateutil | tests.test_parser@2027-01-01 | https://github.com/ToukoUrsin/dateutil/pull/1 |
| salesforce/tough-cookie | lib/__tests__/ietf.spec.ts@2028-02-29 | https://github.com/ToukoUrsin/tough-cookie/pull/1 |

| Repo | Group | Rule | Reason |
| --- | --- | --- | --- |
| workalendar/workalendar | workalendar.tests.test_asia.SingaporeTest@2038-01-19 | a suite | 2 test(s) fail at 2031-01-01T12:00:00.000Z: workalendar.tests.test_asia.SingaporeTest::test_deepavali_current_year, workalendar.tests.test_asia.SingaporeTest::… |

- SonarQube issues Tirion fixed during the night (the gate's SonarQube rounds): 0.

- Process stops: 37 (15 by the watchman, 11 crashes). Resumes from a checkpoint: 109.
- Repeated steps: 52. Repeated units of work: 5. Units reused after a stop: 42.
- Model calls: 38 (26086 input and 2771 output tokens) through the relay.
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

- `runs/night-1/night-2026-12-21.log` is night 1, 21-22 Dec 2026, one log in three parts:
  - part 1, 13:13-17:15 UTC, ends when the disk is full;
  - part 2, 18:43-19:46 UTC, ends with the out-of-memory crash;
  - part 3, 20:47-07:24 UTC, nobody touched it (10.6 hours).
- `runs/run-2/night-2026-12-22.log` is run 2, 22 Dec 07:26 UTC to 23 Dec 06:15 UTC, with redeploys at 08:11, 08:36, 11:13 and 13:55; from 13:55 to 06:15 nobody touched it (16.3 hours).
- `runs/events.jsonl`, `runs/morning-report.md` and `runs/report.json` cover both runs. The report was rebuilt from the ledger after run 2 ended (`node src/cli.ts report`).

Every stop is in the logs: the watchman's random SIGKILLs (`by: watchman` in `events.jsonl`), the crashes, and my redeploys.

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
- **CI.** GitHub Actions on this account are blocked by a billing lock, so `.github/workflows/sonarcloud.yml` does not run. The SonarQube Cloud analysis of main is run with the same steps (tests with lcov coverage, then `npx @sonar/scan`) from a sandbox.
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

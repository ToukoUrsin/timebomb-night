# Time Bomb Night

A night shift of AI agents that moves the clock forward on real test suites, finds what will break on a future date, has Tirion fix it, and merges only when SonarQube agrees.

## Why

On 1 January 2022, on-premises Microsoft Exchange servers stopped delivering email because a date value, 2201010001, no longer fit the variable that held it ([Microsoft Exchange Team blog, "Email Stuck in Exchange On-premises Transport Queues"](https://techcommunity.microsoft.com/blog/exchange/email-stuck-in-exchange-on-premises-transport-queues/3049447)). The same kind of bug sits in test suites and code today, for example a test certificate that expires or a date written without a year. It stays quiet and goes off on a date nobody wrote down. This crew moves the clock forward on real test suites to find these bugs before that date, and fixes them in plain code.

## Results

<!-- numbers:start -->
The numbers appear here after the first real night (`npm run numbers`).
<!-- numbers:end -->

## The crew

Each repo is one Omega workflow (`defineWorkflow` from @future-agi/omega-core), one step per role.

| Role | What it does | Omega piece | Hands off to |
| --- | --- | --- | --- |
| Scout | Reads fleet.json and our fork's SonarQube issues about dates and time, and puts the riskiest repos and test files first. | agent step (LLM + code) | Time Traveller |
| Time Traveller | Clones the repo, installs with the real clock, runs the suite today and at 2027-01-01, the 2027 European DST switch, 2028-02-29 and 2038-01-19 under libfaketime. A test that passes today and fails at a future date, twice out of two runs, is a time bomb. | tool step (code) | Bisector |
| Bisector | Finds the first day each bomb fails, by binary search between today and the failing date. | tool step (code) | Diagnoser |
| Diagnoser | Reads the failing test, its output and the source it touches, and writes a short diagnosis: cause, file and line, what a real fix looks like. | agent step (LLM) | Fixer |
| Fixer (Tirion) | Fixes the bomb in a git worktree on branch `timebomb/<repo>/<test>`. | tool step running Tirion through `CommandSubagentRunner` | Gatekeeper |
| Gatekeeper | Accepts a fix only if the suite has no new failures on any date (failures already there before the fix are listed, not blocking), the fix policy passes and the pull request's SonarQube quality gate is OK; then squash-merges it in our fork. A failing gate or new SonarQube issues go back to Tirion for up to 2 SonarQube rounds; other failures go back to the Fixer once, then it refuses. | tool step (code, no LLM) | Reporter |
| Reporter | At the deadline writes `runs/morning-report.md` and `runs/report.json`: found, fixed, refused and why, what broke during the night. It may not claim a number the ledger does not hold. | LLM call + code, after the workflows | the morning |

## Tirion and SonarQube

- Every change goes through Tirion. It runs headless (`tirion --prompt ... --format result-json`) as an Omega command-line worker, one task per bomb.
- Before it edits, Tirion reads the fork's open SonarQube issues through Sonar's hosted SonarQube MCP server. It reaches that server through a local proxy (`/mcp/sonarqube` in `src/server.ts`) that adds the token, so Tirion holds no token.
- Tirion is also told to check the files it changed with those SonarQube tools after editing, and fix what they report.
- Nothing merges until the pull request's SonarQube quality gate passes. If the gate fails or the analysis reports new issues, the Gatekeeper fetches the failed conditions and the new issues (rule, severity, file, line, message) and gives them back to Tirion in the same worktree: a SonarQube round (`src/solve.ts`). The new commit goes through the fix policy, the suite at every date and the speed check again, is pushed to the same pull request and analysed afresh. At most 2 rounds; a gate still failing is a refusal with the remaining issues. Silencing SonarQube (NOSONAR, exclusions, editing `sonar-project.properties`) is refused by the fix policy.
- Each round is a durable unit in the ledger, so a resume never repeats a finished round. The pull request body has a "SonarQube rounds" section, and the morning report, `report.json` and the numbers count the SonarQube issues Tirion fixed during the night.
- The fix policy is plain code (`src/policy.ts`, unit-tested). It refuses a diff that freezes or mocks the clock, only bumps a date or year further into the future, skips, deletes or weakens tests, or touches files outside the source and test folders. Every refusal names the rule and the line.
- This repo is analysed by SonarQube Cloud too (project `toukoursin_timebomb-night`). On every push to `main` and every pull request, `.github/workflows/sonarcloud.yml` runs the tests with coverage (`coverage/lcov.info`) and then the scan; `sonar-project.properties` holds the settings. It needs the `SONAR_TOKEN` repository secret.

This reaches the "Best" level of the brief: Tirion fixes, and SonarQube decides what merges.

## Pull the plug

- After every step, a checkpoint is written to `state/<repo>.checkpoint.json` (write to a temporary file, then rename). A restart resumes each unfinished repo from its checkpoint and skips finished ones.
- Omega's durable journal records each step. On restart, claims left by a crashed process are released, so a cut-off step runs again cleanly.
- Every unit of work (install, suite run at a date, confirmation run, bisect probe, gate run) is saved in the ledger when it ends. A resume reads it back instead of running it again. Forks, branches, pull requests and merges are keyed and checked first, so a resume never opens a second pull request or merges twice.
- The night watchman (`--chaos N`) kills the crew with SIGKILL N times at random moments during the night and starts it again. The log shows each stop and where the crew picked up; `replay-check` fails if any finished step was repeated.

Try it yourself in two minutes on `examples/bomb-repo`, a tiny repo with a time bomb in it. It is a Node suite, so it moves its clock with the Node date offset and needs no libfaketime (only `CLOCK_MODE=faketime` does). Without `OMEGA_BASE_URL` the agents talk to a local fake model.

```sh
npm install
npm run try                  # stop it at any moment: Ctrl+C or kill -9
npm run try                  # it picks up from the last saved step
npm run try -- --chaos 2     # let the watchman kill it twice
npm run try -- --fresh       # start over
```

The log and the report are in `.try/runs/`.

## Run it

You need Node 22.18 or newer, libfaketime and git (and the `gh` CLI and `sonar-scanner` for pull requests and analysis). Copy `.env.example` to `.env` and fill it in; it lists every variable.

```sh
npm install
npm test
node src/cli.ts night --fleet fleet.json --until 2026-12-22T07:24:00Z [--chaos N]
node src/cli.ts status        # where every repo stands
node src/cli.ts report        # write the morning report now
node src/cli.ts replay-check  # fail if a finished step was repeated
node src/cli.ts regate [--repo owner/name]  # gate again the saved fixes refused by rule "a suite" (Tirion is not run)
node src/cli.ts retry-failed --fleet fleet.json  # retry once the repos that failed for an infrastructure reason (at most 2 retries each)
npm run numbers               # fill the results section of this README
```

Run the same `night` command again after any crash; it resumes.

Docker and Fly: the image (`Dockerfile`) starts `scripts/start.sh`, which serves the page and then runs the night under the watchman. Set `NIGHT_FROM` and `NIGHT_UNTIL`; while `NIGHT_FROM` is ahead, the page is up and the crew waits for it. The real night is `NIGHT_FROM=2026-12-21T13:13:00Z` (sunset in Helsinki, 15:13 local) to `NIGHT_UNTIL=2026-12-22T07:24:00Z` (sunrise, 09:24 local). On Fly (`fly.toml`), state lives on the volume `night_data` mounted at `/data`; set the keys with `fly secrets set` and deploy with `fly deploy`.

## Safety

- Other people's code (installs and test suites) runs as an unprivileged user, `runner`, with no keys.
- Tirion runs as another unprivileged user, `night`, and holds no keys: it reaches the model through a local shim and SonarQube through the local proxy.
- Pull requests and merges happen only on our own forks, never upstream.

## Limits

- One machine with one shared CPU, so a night covers a handful of repos.
- In Node suites the crew moves JavaScript's Date, not the whole process: a preloaded module (`src/clock-shim/date-offset.mjs`, via `NODE_OPTIONS=--import` and `TIMEBOMB_OFFSET_MS`) shifts `Date.now()` and `new Date()`, while timers, `performance.now()` and `process.hrtime` keep real time. Code that reads the time another way (native code, child processes that are not Node) is moved only under libfaketime. It is much faster: libfaketime slowed one vitest suite from 33 s to 4-8 minutes per date.
- Python and other suites, and Node suites with `CLOCK_MODE=faketime`, are moved with libfaketime. Code that reads the time another way still (a static binary, a network time source) can hide a bomb from us.
- Because the Date offset moves only Date, a Node-offset failure can be a shim artifact (expressjs/session's maxAge tests fail 2 days ahead under the offset but pass under libfaketime). So every new Node-offset failure is run again at the same date under libfaketime before it counts: failures that fail there too are confirmed (the report gives the libfaketime command that reproduces them, and the fix and the gate use libfaketime from then on); failures that pass there are dismissed and listed in the report's "Dismissed" section with both commands. Without libfaketime (`FAKETIME_LIB` missing) the group is kept but marked unconfirmed and not counted as a time bomb.
- The log says which way each run moved the clock ("clock: node date offset" or "clock: libfaketime").
- Fixes are capped per repo per night (`MAX_FIXES_PER_REPO`, nearest bombs first); the rest are reported as found, not fixed.

## Built with

- Tirion, the main tool: it wrote this code from prompts, session by session, and it is the crew's Fixer.
- Omega: @future-agi/omega-core, @future-agi/omega-sdk, @future-agi/omega-memory.
- SonarQube Cloud: the quality gate on every pull request, and the MCP server Tirion reads issues from.
- Other AI tools used: Claude (Anthropic), to write SPEC.md and the prompts given to Tirion.

Built by Touko Ursin with AI agents (Claude).

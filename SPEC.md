# SPEC: Time Bomb Night

A small team of AI agents that does one boring developer job overnight: it moves the clock forward on real open-source test suites, finds the tests and code that will break on a future date ("time bombs"), has Tirion fix each one, and merges the fix into our fork only when it stays green on every date, obeys a plain-code fix policy, and passes the SonarQube quality gate. In the morning it leaves an honest report.

Built for the WeMakeDevs Night Shift hackathon: written with Tirion, runs on Omega (@future-agi/omega-core, @future-agi/omega-sdk, @future-agi/omega-memory from npm; never anything from the @omega scope).

## Runtime
- Node.js >= 22.18, ES modules, TypeScript files run directly by Node (type stripping, no build step): `node src/cli.ts ...`. Use only erasable TypeScript syntax (no enums, no namespaces, no parameter properties).
- Tests: `node --test` (built-in runner), files in test/*.test.ts. Keep every test fast (no network).
- Lint-clean, small functions, no dead code, no secrets in the repo. SonarQube Cloud analyses this repo on every push; keep its quality gate green (no new bugs, vulnerabilities, code smells; duplication under 3%; coverage on new code >= 80% where reasonable).

## The night (one run)
`node src/cli.ts night --fleet fleet.json --until 2026-12-22T07:24:00Z` runs until the deadline, then writes the morning report. The same command, run again after any crash, resumes from the last saved step and never repeats finished work.

### The crew (Omega agents with one job each, handing work to the next)
1. **Scout** (LLM agent + code): reads fleet.json (candidate repos with clone URL, language, test command) and, for each repo, the SonarQube issues of our fork for date/time rules; orders the queue so repos and test files with date-risk signals go first. Hands each repo to the Time Traveller.
2. **Time Traveller** (code): clones (shallow) into work/<repo>, installs dependencies with the real clock, runs the test suite once at today's date (baseline) and once at each future date: 2027-01-01T00:00:05Z, the next DST switch in Europe (2027-03-28T01:00:05Z), 2028-02-29T12:00:00Z, 2038-01-19T03:14:10Z. The clock is moved with libfaketime (`LD_PRELOAD=<libfaketime.so.1> FAKETIME="@2027-01-01 00:00:05" DONT_FAKE_MONOTONIC=1 FAKETIME_DONT_RESET=1`), only for the test command, never for installs or network calls. It records per-test results with a machine reporter (mocha/jest/vitest JSON, node --test TAP, pytest junit XML); when a suite gives no per-test results it falls back once to the repo's own test command and its exit code, the whole command then being one suite-level test (exit 0 today, non-zero at a date). A **time bomb** = a test that passes at today's date and fails at a future date, in two runs out of two (flaky tests are dropped). Hands bombs to the Bisector.
3. **Bisector** (code): for each bomb, binary-searches the first date it fails (day precision) between today and the future date where it failed. Hands the bomb (test id, first failing date, failure output) to the Diagnoser.
4. **Diagnoser** (LLM agent): reads the failing test, its output and the source it touches; writes a short diagnosis (cause, the file/line, what a real fix looks like) in plain words. Hands it to the Fixer.
5. **Fixer = Tirion** (command-line worker, Omega CommandSubagentRunner as in cookbook 52): runs `tirion --prompt <task> --format result-json --timeout 900` in a git worktree on branch timebomb/<repo>/<test-slug>. The task gives the diagnosis, the failing command at the future date, the fix policy, and asks Tirion to check the repo's open SonarQube issues through its SonarQube tools before editing. Hands the diff to the Gatekeeper.
6. **Gatekeeper** (code only, no LLM): accepts a fix only if ALL hold:
   a) the whole suite passes at today's date and at all four future dates (same per-test comparison as above, no new failures);
   b) the **fix policy** passes (see below);
   c) the change is pushed to our fork, opened as a pull request there, analysed by SonarQube Cloud, and the pull request's quality gate status is OK.
   Then it merges the pull request (squash) in our fork. If a or b fails, it hands the reason back to the Fixer once; a second failure is a **refusal** with the reason recorded. If c fails, the SonarQube issues are handed back to the Fixer once, then refusal.
7. **Reporter** (LLM agent + code): at the deadline, writes runs/morning-report.md and runs/report.json: what it found (repo, test, first failing date, days of warning), what it fixed (pull request link, gate status), what it refused and why, what broke during the night (crashes, resumes, flaky tests), and the cost. Short, honest, a little funny. It must never claim more than the ledger says.

### Fix policy (plain code, unit-tested)
Refuse a diff that: (1) freezes or mocks the clock (libfaketime, sinon/jest/vitest fake timers, setSystemTime, MockDate, timekeeper, freezegun, time_machine, travel_to); (2) only moves a hardcoded date or year further into the future (any changed line whose only difference is a larger year/date literal); (3) skips, deletes or weakens tests (it.skip, xit, test.skip, @pytest.mark.skip, removed assertions, deleted test files); (4) touches files outside the repo's source and test folders (e.g. CI config, lockfiles) unless the fix is a fixture certificate regenerated relative to now. Every refusal names the rule and the line.

### Durability (the pull-the-plug test)
- Each repo is one Omega workflow run (defineWorkflow with toolStep/agentStep; one superstep per crew step). An onEvent handler writes the checkpoint to state/<repo>.checkpoint.json with write-temp-then-rename before the next step starts (cookbook 39). A restarted process resumes each unfinished repo from its checkpoint (runner.resume) and skips finished repos.
- Side effects are idempotent: forks, branches, pull requests and merges are keyed (e.g. timebomb/<repo>/<test-slug>) and checked before they are created, so a resume never opens a second pull request or merges twice.
- runs/night-<date>.log: one human-readable timestamped line per step ("02:41 traveller pki.js: 4 tests fail at 2027-01-01, pass today"), including "03:12 system process stopped" and "03:13 system picked up again from step 4 of 6" lines. runs/events.jsonl: the same as JSON.
- **Night watchman** (chaos, optional flag --chaos N): the supervisor process starts the crew as a child process and kills it with SIGKILL N times at random moments during the night, then restarts it; the log shows each kill and each resume, and the report counts repeated steps (must be 0).

## Interfaces
- src/cli.ts: commands `night`, `report`, `status`, `replay-check`.
- src/clock.ts (libfaketime runner + result parsers), src/bisect.ts, src/policy.ts, src/sonar.ts (SonarQube Cloud Web API: issues search, project create, quality gate status for a pull request; token from SONAR_TOKEN; sonar-scanner invocation), src/github.ts (fork, branch, pull request, merge via the gh CLI or REST, token from GITHUB_TOKEN), src/tirion.ts, src/crew.ts (Omega agents + workflow), src/ledger.ts (durable state, idempotency keys), src/log.ts, src/report.ts, src/watchman.ts.
- LLM for the Omega agents: an OpenAI-compatible endpoint, OMEGA_BASE_URL + OMEGA_API_KEY + OMEGA_MODEL, through chatCompletionsModel from @future-agi/omega-core. Every LLM call has a fallback so the night never stops on a model error (e.g. the Diagnoser's diagnosis becomes "no diagnosis" and Tirion works from the failing output).
- .env.example lists every variable. README.md explains what the agents do and how to run them.

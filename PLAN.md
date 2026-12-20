# PLAN: Time Bomb Night

Build order, one module at a time, each with its own `test/<module>.test.ts` (fast, no network). SPEC.md stays the source of truth.

1. **Scaffold + foundations**: package.json, .env.example, `src/log.ts` (night log + events.jsonl), `src/ledger.ts` (atomic JSON, job records, idempotency keys), `src/policy.ts` (fix policy over a unified diff), `src/bisect.ts` (first failing day). Tests for each.
2. **`src/clock.ts`, parsers**: per-test result parsers for mocha/jest/vitest JSON, node --test TAP and pytest junit XML into one `{testId: pass|fail}` shape. Tests with small fixture outputs.
3. **`src/clock.ts`, runner**: build the libfaketime environment for one test command (LD_PRELOAD, FAKETIME, DONT_FAKE_MONOTONIC, FAKETIME_DONT_RESET; never for installs), run the suite at today and the four future dates, detect time bombs (pass today, fail at a future date in 2 of 2 runs; flaky dropped). Tests with a fake process runner.
4. **`src/sonar.ts`**: SonarQube Cloud Web API (issues search for date/time rules, project create, pull request quality gate status) and the sonar-scanner invocation; token from SONAR_TOKEN. Tests with a fake fetch.
5. **`src/github.ts`**: fork, branch, pull request, squash merge via gh/REST with GITHUB_TOKEN; every side effect keyed in the ledger and checked before creation. Tests with a fake gh runner (no second PR, no second merge on replay).
6. **`src/tirion.ts`**: the Fixer task prompt (diagnosis, failing command at the future date, fix policy, "check SonarQube issues first") and the Omega CommandSubagentRunner call (`tirion --prompt <task> --format result-json --timeout 900`) in a git worktree on `timebomb/<repo>/<test-slug>`. Tests with a fake command.
7. **Gatekeeper** (pure decision in `src/crew.ts`): rules a) all dates green with no new failures, b) policy ok, c) PR quality gate OK; one hand-back to the Fixer, then refusal with the reason. Tests over a table of outcomes.
8. **`src/crew.ts`, agents + workflow**: Scout, Diagnoser and Reporter as Omega agents via chatCompletionsModel (OMEGA_BASE_URL/OMEGA_API_KEY/OMEGA_MODEL) with a fallback for every LLM call; one defineWorkflow per repo (toolStep/agentStep, one superstep per crew step); onEvent writes `state/<repo>.checkpoint.json` atomically; resume via runner.resume. Tests with a fake model and a crash/resume replay.
9. **`src/report.ts`**: runs/morning-report.md and runs/report.json strictly from the ledger (found, fixed, refused, what broke, repeated steps, cost). Tests that the report never claims more than the ledger.
10. **`src/cli.ts`**: `night --fleet --until [--chaos N]`, `report`, `status`, `replay-check`; resume skips finished repos. Tests with fake crew.
11. **`src/watchman.ts`**: supervisor that runs the crew as a child, SIGKILLs it N times at random moments, restarts it, logs each kill/resume. Test with a tiny child script.
12. **README.md, fleet.json sample, dry run**: explain the crew and how to run it; end-to-end night against a local fixture repo with a planted time bomb.

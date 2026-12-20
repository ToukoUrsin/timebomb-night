import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitHub, GitHubError } from '../src/github.ts';
import { Ledger } from '../src/ledger.ts';
import type { ProcessRequest, ProcessResult } from '../src/process.ts';

/** A fake gh/git that keeps pull request state, so replays can be checked. */
function fakeGh() {
  const calls: string[] = [];
  const prs: Array<{ number: number; url: string; head: string; state: string }> = [];
  const ok = (stdout: string): ProcessResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false });
  const run = async (request: ProcessRequest): Promise<ProcessResult> => {
    const args = request.args ?? [];
    const line = `${request.command} ${args.join(' ')}`;
    calls.push(line);
    assert.equal(request.keepSecrets, true);
    if (line === 'gh api user --jq .login') return ok('night-bot\n');
    if (line === 'git rev-parse HEAD') return ok('abc123\n');
    if (line.startsWith('gh pr list')) {
      const head = args[args.indexOf('--head') + 1];
      return ok(JSON.stringify(prs.filter((p) => p.head === head && p.state === 'OPEN').map(({ number, url }) => ({ number, url }))));
    }
    if (line.startsWith('gh pr create')) {
      const repo = args[args.indexOf('--repo') + 1];
      const number = prs.length + 1;
      const url = `https://github.com/${repo}/pull/${number}`;
      prs.push({ number, url, head: args[args.indexOf('--head') + 1], state: 'OPEN' });
      return ok(`Creating pull request\n${url}\n`);
    }
    if (line.startsWith('gh pr view')) return ok(JSON.stringify({ state: prs[Number(args[2]) - 1].state }));
    if (line.startsWith('gh pr merge')) prs[Number(args[2]) - 1].state = 'MERGED';
    return ok('');
  };
  return { calls, prs, run };
}

const tempLedger = () => new Ledger({ dir: mkdtempSync(join(tmpdir(), 'tbn-gh-')) });

test('ensureFork forks once and remembers the fork', async () => {
  const gh = fakeGh();
  const ledger = tempLedger();
  assert.equal(await new GitHub({ ledger, run: gh.run }).ensureFork('Peculiar/pki.js'), 'night-bot/pki.js');
  assert.equal(await new GitHub({ ledger, run: gh.run }).ensureFork('Peculiar/pki.js'), 'night-bot/pki.js');
  assert.equal(gh.calls.filter((c) => c.startsWith('gh repo fork')).length, 1);
});

test('a replay never opens a second pull request or merges twice', async () => {
  const gh = fakeGh();
  const ledger = tempLedger();
  const first = new GitHub({ ledger, run: gh.run });
  const fork = await first.ensureFork('Peculiar/pki.js');
  await first.pushBranch('/w/wt', fork, 'timebomb/x/cert');
  const pr = await first.ensurePullRequest(fork, 'timebomb/x/cert', 'main', 'Fix cert', 'body');
  assert.equal(await first.mergePullRequest(fork, pr.number), true);

  const replay = new GitHub({ ledger, run: gh.run });
  await replay.pushBranch('/w/wt', fork, 'timebomb/x/cert');
  assert.deepEqual(await replay.ensurePullRequest(fork, 'timebomb/x/cert', 'main', 'Fix cert', 'body'), pr);
  assert.equal(await replay.mergePullRequest(fork, pr.number), false);
  assert.equal(gh.prs.length, 1);
  assert.equal(gh.calls.filter((c) => c.startsWith('gh pr merge')).length, 1);
  assert.equal(gh.calls.filter((c) => c.startsWith('git push')).length, 1);
  assert.ok(gh.calls.includes('git push --force https://github.com/night-bot/pki.js.git HEAD:refs/heads/timebomb/x/cert'));
});

test('updatePullRequestBody edits the body with gh pr edit once per body, only on our fork', async () => {
  const gh = fakeGh();
  const github = new GitHub({ ledger: tempLedger(), run: gh.run });
  const fork = await github.ensureFork('Peculiar/pki.js');
  const pr = await github.ensurePullRequest(fork, 'timebomb/x/cert', 'main', 'Fix cert', 'pending');
  await github.updatePullRequestBody(fork, pr.number, 'gate OK');
  await github.updatePullRequestBody(fork, pr.number, 'gate OK');
  assert.deepEqual(gh.calls.filter((c) => c.startsWith('gh pr edit')), ['gh pr edit 1 --repo night-bot/pki.js --body gate OK']);
  await assert.rejects(github.updatePullRequestBody('Peculiar/pki.js', 1, 'x'), /not our fork/);
});

test('ensurePullRequest returns an open pull request found on the fork', async () => {
  const gh = fakeGh();
  const github = new GitHub({ ledger: tempLedger(), run: gh.run });
  const fork = await github.ensureFork('Peculiar/pki.js');
  gh.prs.push({ number: 1, url: 'https://github.com/night-bot/pki.js/pull/1', head: 'b', state: 'OPEN' });
  assert.equal((await github.ensurePullRequest(fork, 'b', 'main', 't', 'b')).number, 1);
  assert.equal(gh.calls.some((c) => c.startsWith('gh pr create')), false);
});

test('mergePullRequest skips a pull request merged elsewhere', async () => {
  const gh = fakeGh();
  const github = new GitHub({ ledger: tempLedger(), run: gh.run });
  const fork = await github.ensureFork('Peculiar/pki.js');
  gh.prs.push({ number: 1, url: 'u', head: 'b', state: 'MERGED' });
  assert.equal(await github.mergePullRequest(fork, 1), false);
  assert.equal(gh.calls.some((c) => c.startsWith('gh pr merge')), false);
});

test('pull requests are never opened, pushed or merged on the upstream repo', async () => {
  const gh = fakeGh();
  const github = new GitHub({ ledger: tempLedger(), run: gh.run });
  await github.ensureFork('Peculiar/pki.js');
  await assert.rejects(github.ensurePullRequest('Peculiar/pki.js', 'b', 'main', 't', 'b'), GitHubError);
  await assert.rejects(github.pushBranch('/w', 'Peculiar/pki.js', 'b'), /not our fork/);
  await assert.rejects(github.mergePullRequest('Peculiar/pki.js', 1), /not our fork/);
  await assert.rejects(github.ensurePullRequest('night-bot/other', 'b', 'main', 't', 'b'), /not our fork/);
  await assert.rejects(github.ensureFork('night-bot/own'), /we own it/);
  await assert.rejects(github.ensureFork('no-slash'), /owner\/name/);
  assert.equal(gh.calls.some((c) => c.includes('Peculiar/pki.js') && !c.startsWith('gh repo fork')), false);
});

test('ensureFork forks into an organization and gh failures surface', async () => {
  const gh = fakeGh();
  const github = new GitHub({ ledger: tempLedger(), run: gh.run, org: 'night-org' });
  assert.equal(await github.ensureFork('a/b'), 'night-org/b');
  assert.ok(gh.calls.includes('gh repo fork a/b --clone=false --org night-org'));
  const failing = new GitHub({ ledger: tempLedger(), run: async () => ({ exitCode: 1, stdout: '', stderr: 'HTTP 401', timedOut: false }) });
  await assert.rejects(failing.ensureFork('a/b'), /gh api user failed: HTTP 401/);
});

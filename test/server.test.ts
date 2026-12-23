import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.ts';
import { Ledger, writeJsonAtomic } from '../src/ledger.ts';
import { createRunLog } from '../src/log.ts';
import { eventTicks, isLocal, nightServer } from '../src/server.ts';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The JSON a route answers, loosely typed for assertions. */
async function getJson(url: string): Promise<any> {
  return (await fetch(url)).json();
}

async function withServer(env: NodeJS.ProcessEnv, check: (base: string, root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'tbn-server-'));
  const server = nightServer({ root, env, now: () => new Date('2026-12-21T20:00:00Z') });
  try {
    await check(await listen(server), root);
  } finally {
    server.close();
  }
}

function night(root: string): void {
  const ledger = new Ledger({ dir: join(root, 'state') });
  ledger.saveJob('acme/pki', { status: 'running', step: 2 });
  ledger.mark('found:acme/pki', [{ group: 'test/cert.js@2027-01-01', file: 'test/cert.js', testIds: ['test/cert.js::cert valid'], firstFailingDate: '2027-01-01', daysOfWarning: 11, tonight: true }]);
  const log = createRunLog({ dir: join(root, 'runs'), now: () => new Date('2026-12-21T18:00:00Z') });
  log.write('crew', 'night starts: 1 repo(s)', { event: 'night.start' });
  log.write('traveller', 'acme/pki: 1 test(s) in 1 file pass today and fail from 2027-01-01', { repo: 'acme/pki', step: 'traveller', event: 'step.finished' });
  log.write('system', 'process stopped by the chaos monkey', { event: 'stopped' });
  log.write('system', 'picked up again from step 2 of 7 (acme/pki)', { event: 'picked-up' });
}

test('the page, the health check and a live report from the ledger and the events', async () => {
  await withServer({}, async (base, root) => {
    night(root);
    assert.match(await (await fetch(`${base}/`)).text(), /The longest night/);
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    const report = await getJson(`${base}/api/report`);
    assert.equal(report.final, false);
    assert.deepEqual(report.current, { repo: 'acme/pki', step: 2, of: 7 });
    assert.equal(report.found[0].group, 'test/cert.js@2027-01-01');
    assert.deepEqual(report.ticks.map((t: { kind: string }) => t.kind), ['found', 'crash', 'resume']);
    assert.equal(report.log.length, 4);
    assert.equal(report.interruptions.length, 2);
    assert.match(report.log[0], /^18:00 crew night starts/);
  });
});

test('an interruption is a short line for the page, with the full line as its detail; the page hides it behind "full error"', async () => {
  await withServer({}, async (base, root) => {
    const log = createRunLog({ dir: join(root, 'runs'), now: () => new Date('2026-12-21T18:00:00Z') });
    const trace = 'crew crashed: TypeError: x is undefined\n    at run (src/crew.ts:10:3)\n'.repeat(10);
    log.write('system', trace, { event: 'gave-up' });
    log.write('system', 'process stopped', { event: 'stopped' });
    const report = await getJson(`${base}/api/report`);
    const [crash, stop] = report.interruptions;
    assert.equal(crash.text, '18:00 system crew crashed: TypeError: x is undefined');
    assert.match(crash.detail, /at run \(src\/crew\.ts:10:3\)/);
    assert.deepEqual(stop, { text: '18:00 system process stopped' });
    const page = await (await fetch(`${base}/`)).text();
    assert.match(page, /from '\/page\.js'/);
    const script = await fetch(`${base}/page.js`);
    assert.equal(script.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.match(await script.text(), /<summary>' \+ esc\(label \|\| 'full error'\) \+ '<\/summary><pre class="err">/);
    assert.match(await (await fetch(`${base}/brief.js`)).text(), /export function brief/);
    assert.match(await (await fetch(`${base}/dismissed.js`)).text(), /export function dismissedFiles/);
    assert.doesNotMatch(page, /<details class="full"[^>]* open>/);
  });
});

test('only the page and its own scripts are served from web/; traversal and other paths get 404', async () => {
  await withServer({}, async (base) => {
    for (const path of ['/', '/page.js', '/brief.js', '/dismissed.js', '/summary.js']) {
      assert.equal((await fetch(`${base}${path}`)).status, 200, path);
    }
    const refused = ['/../package.json', '/%2e%2e/package.json', '/%2E%2E%2Fpackage.json', '/web/../src/server.ts',
      '/..%2f..%2fetc%2fpasswd', '/%2e%2e%2fsrc%2fserver.ts', '/index.html', '/web/page.js', '/page.js/', '/PAGE.JS', '/page.js%00.html'];
    for (const path of refused) {
      // A raw request line, so neither fetch nor URL normalises the path before the server sees it.
      const status = await rawStatus(base, path);
      assert.equal(status, 404, path);
    }
  });
});

/** The status of a GET with this exact request target. */
async function rawStatus(base: string, target: string): Promise<number> {
  const { port } = new URL(base);
  const socket = connect(Number(port), '127.0.0.1');
  socket.end(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
  let answer = '';
  for await (const chunk of socket) answer += chunk;
  return Number(answer.split(' ')[1]);
}

test('the written report.json gives the opening, never the numbers (a stale one cannot hide the ledger); /api/events pages by line', async () => {
  await withServer({}, async (base, root) => {
    night(root);
    writeJsonAtomic(join(root, 'runs', 'report.json'), { opening: 'A quiet night.', found: [] });
    const report = await getJson(`${base}/api/report`);
    assert.equal(report.final, true);
    assert.equal(report.opening, 'A quiet night.');
    assert.deepEqual(report.found.map((b: { group: string }) => b.group), ['test/cert.js@2027-01-01']);
    const page = await getJson(`${base}/api/events?since=3`);
    assert.equal(page.next, 4);
    assert.deepEqual(page.events.map((e: { message: string }) => e.message), ['picked up again from step 2 of 7 (acme/pki)']);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
  });
});

/** The real machine's shape: an older ledger with no history file, its decisions and dismissals only in the night log, and a stale report.json. */
function olderNight(root: string): void {
  const ledger = new Ledger({ dir: join(root, 'state') });
  ledger.saveJob('acme/pki', { status: 'done', step: 7 });
  ledger.saveJob('acme/cookie', { status: 'failed', step: 2, detail: { error: 'workflow failed' } });
  ledger.saveJob('acme/big', { status: 'failed', step: 1, detail: { error: 'npm ERR! ENOSPC: no space left' } });
  ledger.saveJob('acme/py', { status: 'cannot-run', step: 1, detail: { reason: 'no Node suite' } });
  const log = createRunLog({ dir: join(root, 'runs'), now: () => new Date('2026-12-21T18:00:00Z') });
  log.write('gatekeeper', 'acme/pki: test/a.js@2027-01-01 fixed and merged (https://github.com/us/pki/pull/2, quality gate OK, 1 attempt)',
    { repo: 'acme/pki', group: 'test/a.js@2027-01-01', status: 'fixed' });
  log.write('gatekeeper', 'acme/cookie: test/c.js@2028-02-29 fixed and merged (https://github.com/us/cookie/pull/1, quality gate OK, 1 attempt)',
    { repo: 'acme/cookie', group: 'test/c.js@2028-02-29', status: 'fixed' });
  log.write('traveller', 'acme/session: test/s.js at 2027-01-01 dismissed: failed only under the Node Date offset',
    { repo: 'acme/session', event: 'confirm.dismissed', file: 'test/s.js', date: '2027-01-01T00:00:00.000Z' });
  log.write('crew', 'acme/cookie: recheck for build b1: done', { event: 'retry.done', repo: 'acme/cookie', attempt: 1, result: 'done', recheck: 'b1' });
  writeJsonAtomic(join(root, 'runs', 'report.json'), { opening: 'Old.', fixed: [], dismissed: [], repos: { failed: ['acme/cookie'] } });
}

const lists = (r: any) => ({
  fixed: r.fixed.map((f: { repo: string; group: string; pr: unknown }) => [f.repo, f.group, f.pr]),
  dismissed: r.dismissed.map((d: { repo: string; file: string }) => [d.repo, d.file]),
  failed: r.repos.failed,
  couldNotSetUp: r.repos.couldNotSetUp.map((c: { repo: string }) => c.repo),
  cannotRun: r.repos.cannotRun.map((c: { repo: string }) => c.repo),
});

test('/api/report and the report command build the same lists from an older ledger and its night log', async () => {
  await withServer({}, async (base, root) => {
    olderNight(root);
    const before = lists(await getJson(`${base}/api/report`));
    assert.deepEqual(before, {
      fixed: [['acme/pki', 'test/a.js@2027-01-01', { number: 2, url: 'https://github.com/us/pki/pull/2' }], ['acme/cookie', 'test/c.js@2028-02-29', { number: 1, url: 'https://github.com/us/cookie/pull/1' }]],
      dismissed: [['acme/session', 'test/s.js']],
      failed: [],
      couldNotSetUp: ['acme/big'],
      cannotRun: ['acme/py'],
    }, 'not the stale report.json');
    assert.equal(await main(['report'], { root, env: {}, out: () => undefined, now: () => new Date('2026-12-21T20:00:00Z') }), 0);
    assert.deepEqual(lists(JSON.parse(readFileSync(join(root, 'runs', 'report.json'), 'utf8'))), before);
    assert.deepEqual(lists(await getJson(`${base}/api/report`)), before);
  });
});

test('gatekeeper decisions become merged and refused ticks', () => {
  const ticks = eventTicks([
    { ts: 't1', role: 'gatekeeper', message: 'x', data: { status: 'fixed' } },
    { ts: 't2', role: 'gatekeeper', message: 'y', data: { status: 'refused' } },
    { ts: 't3', role: 'traveller', message: 'a/b: no time bombs', data: { step: 'traveller', event: 'step.finished' } },
  ]);
  assert.deepEqual(ticks, [{ ts: 't1', kind: 'merged' }, { ts: 't2', kind: 'refused' }]);
});

test('the model shim lists OMEGA_MODEL, refuses /v1/responses, and answers this machine only', async () => {
  await withServer({ OMEGA_MODEL: 'omega-1' }, async (base) => {
    assert.deepEqual(await (await fetch(`${base}/v1/models`)).json(), { object: 'list', data: [{ id: 'omega-1', object: 'model' }] });
    const responses = await fetch(`${base}/v1/responses`, { method: 'POST', body: '{}' });
    assert.equal(responses.status, 404);
    assert.equal(await responses.text(), '');
  });
  assert.equal(isLocal('127.0.0.1'), true);
  assert.equal(isLocal('::1'), true);
  assert.equal(isLocal('::ffff:127.0.0.1'), true);
  assert.equal(isLocal('10.0.0.5'), false);
  assert.equal(isLocal(undefined), false);
});

test('chat completions go to the relay with RELAY_KEY and the stream passes through', async () => {
  const seen: Array<{ url?: string; auth?: string; body: string }> = [];
  const relay = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push({ url: req.url, auth: req.headers.authorization, body });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"a":1}\n\n');
    setTimeout(() => res.end('data: [DONE]\n\n'), 20);
  });
  const relayBase = await listen(relay);
  try {
    await withServer({ RELAY_BASE_URL: `${relayBase}/v1/`, RELAY_KEY: 'test-relay-key' }, async (base) => {
      const answer = await fetch(`${base}/v1/chat/completions`, { method: 'POST', body: '{"stream":true}' });
      assert.equal(answer.headers.get('content-type'), 'text/event-stream');
      assert.equal(await answer.text(), 'data: {"a":1}\n\ndata: [DONE]\n\n');
    });
  } finally {
    relay.close();
  }
  assert.deepEqual(seen, [{ url: '/v1/chat/completions', auth: 'Bearer test-relay-key', body: '{"stream":true}' }]);
});

test('the SonarQube MCP proxy adds the token, keeps the MCP session headers and streams the answer back', async () => {
  const seen: Array<{ method?: string; headers: Record<string, unknown>; body: string }> = [];
  const sonar = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { authorization, accept, 'content-type': type, 'mcp-session-id': session } = req.headers;
    seen.push({ method: req.method, headers: { authorization, accept, type, session }, body });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 's-1' });
    res.write('event: message\ndata: {"jsonrpc":"2.0","id":1}\n\n');
    setTimeout(() => res.end(), 20);
  });
  const sonarBase = await listen(sonar);
  try {
    await withServer({ SONAR_MCP_URL: `${sonarBase}/mcp`, SONAR_TOKEN: 'test-sonar-token' }, async (base) => {
      const headers = { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-session-id': 's-1' };
      const answer = await fetch(`${base}/mcp/sonarqube`, { method: 'POST', headers, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
      assert.equal(answer.headers.get('content-type'), 'text/event-stream');
      assert.equal(answer.headers.get('mcp-session-id'), 's-1');
      assert.equal(await answer.text(), 'event: message\ndata: {"jsonrpc":"2.0","id":1}\n\n');
      assert.equal((await fetch(`${base}/mcp/sonarqube`, { method: 'DELETE' })).status, 405);
    });
    await withServer({ SONAR_MCP_URL: `${sonarBase}/mcp` }, async (base) => {
      assert.equal((await fetch(`${base}/mcp/sonarqube`, { method: 'POST', body: '{}' })).status, 503);
    });
  } finally {
    sonar.close();
  }
  assert.deepEqual(seen, [{
    method: 'POST',
    headers: { authorization: 'Bearer test-sonar-token', accept: 'application/json, text/event-stream', type: 'application/json', session: 's-1' },
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
  }]);
});

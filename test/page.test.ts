import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bombsHtml, glanceHtml, shortened, wrongHtml } from '../web/page.js';
import { bombList, glance } from '../web/summary.js';

const trace = [
  'sonar-scanner failed (exit 1): ERROR: Error during SonarScanner execution',
  'java.lang.IllegalStateException: Unable to load component class org.sonar.scanner.report.ReportPublisher',
  '\tat org.sonar.core.platform.ComponentContainer.startComponents(ComponentContainer.java:123)',
  '\tat org.sonar.scanner.bootstrap.GlobalContainer.doAfterStart(GlobalContainer.java:136)',
  'Caused by: org.sonarqube.ws.client.HttpException: Error 401 on https://sonarcloud.io/api/ce/submit',
  '\tat org.sonarqube.ws.client.BaseResponse.failIfNotSuccessful(BaseResponse.java:34)',
].join('\n');

/** Tonight's saved report, as an older server wrote it: the reasons are the full text and there is no "detail". */
function oldReport() {
  const report = JSON.parse(readFileSync(new URL('fixtures/night/report.json', import.meta.url), 'utf8'));
  report.refused[0].reason = trace;
  report.repos.cannotRun[0].reason = trace;
  report.error = trace;
  report.final = true;
  return report;
}

test('a long reason with no "detail" is shortened on the page; the full text is behind a collapsed "full error"', () => {
  const report = oldReport();
  const bombs = bombsHtml(report, true, []).html;
  const wrong = wrongHtml(report, []);
  for (const html of [bombs, wrong]) {
    assert.doesNotMatch(html.replace(/<details[\s\S]*?<\/details>/g, ''), /ComponentContainer|\tat /);
    assert.match(html, /<details class="full" data-key="[^"]*"><summary>full error<\/summary><pre class="err">sonar-scanner failed/);
  }
  assert.match(bombs, /Refused: b policy date-bump<\/span><div class="muted">sonar-scanner failed \(exit 1\): [^<]*HttpException: Error 401/);
  assert.match(wrong, /Refused a fix for acme\/clock\.py .*: sonar-scanner failed \(exit 1\): [^<]*HttpException/);
  assert.match(wrong, /acme\/legacy: its suite cannot run here \(sonar-scanner failed \(exit 1\): [^<]*HttpException/);
  assert.match(wrong, /The morning report could not be written in full: sonar-scanner failed/);
  assert.equal(wrong.match(/<summary>full error<\/summary>/g)?.length, 3);
});

test('a short reason has no toggle, and a record with its own short form keeps it', () => {
  const wrong = wrongHtml(JSON.parse(readFileSync(new URL('fixtures/night/report.json', import.meta.url), 'utf8')), []);
  assert.match(wrong, /policy date-bump at tests\/test_week\.py:9/);
  assert.doesNotMatch(wrong, /full error/);
  assert.deepEqual(shortened('scanner failed', trace), { reason: 'scanner failed', detail: trace });
});

const dismissedAt = (date: string, reason = 'clock-shim artifact') =>
  ({ repo: 'expressjs/session', file: 'test/session.js', date: `${date}T00:00:00.000Z`, testIds: ['a'], nodeCommand: `node ${date}`, faketimeCommand: `faketime ${date}`, reason });

test('dismissed failures show one grey row per repo and file; the earliest date\'s commands are behind a collapsed toggle', () => {
  const html = bombsHtml({ generatedAt: '2026-12-22T07:00:00Z', dismissed: [dismissedAt('2038-01-19'), dismissedAt('2027-01-01'), dismissedAt('2030-01-01')] }, true, []).html;
  assert.equal(html.match(/<li class="bomb dismissed">/g)?.length, 1);
  assert.match(html, /checked at 2027-01-01, 2030-01-01, 2038-01-19</);
  assert.match(html, /Dismissed: clock-shim artifact/);
  assert.match(html, /<details class="full" data-key="[^"]*"><summary>commands \(2027-01-01\)<\/summary><pre class="err">Node offset: node 2027-01-01\nlibfaketime: faketime 2027-01-01<\/pre><\/details>/);
  assert.doesNotMatch(html, /node 2038/);
});

/** A night with every kind of time bomb, each kind out of date order. */
function mixedNight() {
  const bomb = (repo: string, date: string, days: number) => ({ repo, group: `test/${repo}.js@${date}`, testIds: ['t'], firstFailingDate: `${date}T00:00:00.000Z`, daysOfWarning: days });
  const found = [bomb('found', '2027-02-01', 41), bomb('refused', '2027-03-01', 69), bomb('late', '2038-01-19', 4046), bomb('merged', '2027-05-01', 130), bomb('early', '2027-01-01', 10), bomb('gateRed', '2027-01-02', 11)];
  const pr = (n: number) => ({ number: n, url: `https://github.com/us/x/pull/${n}` });
  return {
    generatedAt: '2026-12-22T07:00:00Z',
    found: found.map((b, i) => (i === 2 ? { ...b, unconfirmed: 'libfaketime missing' } : b)),
    fixed: [{ ...found[3], qualityGate: 'OK', pr: pr(1), files: [{ path: 'src/a.js', added: 2, removed: 1 }] }, { ...found[4], qualityGate: 'OK', pr: pr(2) }, { ...found[5], qualityGate: 'ERROR' }],
    refused: [{ ...found[1], rule: 'b policy date-bump', reason: 'only bumped a date' }, { ...found[2], rule: 'no-change', reason: 'Tirion changed no file' }],
    dismissed: [dismissedAt('2027-01-01'), dismissedAt('2030-01-01', 'clock-sensitive: fails at any date after today, not a dated bomb'), { ...dismissedAt('2027-01-01'), repo: 'other/repo' }],
    repos: { checked: 9, couldNotSetUp: [{ repo: 'big/mono', reason: 'no disk space' }] },
  };
}

test('the time bombs read merged first, then other fixes, refused, found and dismissed, each nearest date first', () => {
  assert.deepEqual(bombList(mixedNight()).map((b) => `${b.kind} ${b.repo}`), [
    'merged early', 'merged merged', 'fixed gateRed', 'refused refused', 'refused late', 'found found',
    'dismissed expressjs/session', 'dismissed other/repo', 'dismissed expressjs/session',
  ]);
  const html = bombsHtml(mixedNight(), true, []).html;
  assert.match(html, /<span class="green">Merged · SonarQube gate OK<\/span><\/div><div class="links"><a href="https:\/\/github.com\/us\/x\/pull\/2">pull request<\/a>/);
  assert.match(html, /changed src\/a\.js \+2 -1/);
  assert.ok(html.indexOf('Refused: b policy') < html.indexOf('Dismissed: clock-sensitive'));
});

test('the top section counts from the report: confirmed bombs and repos, merged with links, dismissed by kind, refused, not set up', () => {
  assert.deepEqual(glance(mixedNight()), {
    confirmed: 5,
    confirmedRepos: 5,
    merged: [{ repo: 'merged', group: 'test/merged.js@2027-05-01', url: 'https://github.com/us/x/pull/1' }, { repo: 'early', group: 'test/early.js@2027-01-01', url: 'https://github.com/us/x/pull/2' }],
    dismissed: { total: 3, shimArtifacts: 2, clockSensitive: 1 },
    refused: [{ repo: 'refused', group: 'test/refused.js@2027-03-01', reason: 'only bumped a date', detail: undefined }, { repo: 'late', group: 'test/late.js@2038-01-19', reason: 'Tirion changed no file', detail: undefined }],
    couldNotSetUp: [{ repo: 'big/mono', reason: 'no disk space' }],
  });
  const html = glanceHtml(mixedNight());
  assert.match(html, /<b>5 time bombs confirmed in 5 repos<\/b>/);
  assert.match(html, /<b>2 fixes merged<\/b><div class="muted small"><a href="https:\/\/github.com\/us\/x\/pull\/1">merged test\/merged\.js@2027-05-01<\/a>/);
  assert.match(html, /3 false alarms dismissed \(2 clock-shim artifacts, 1 clock-sensitive\)/);
  assert.match(html, /1 repo could not be set up/);
});

test('what went wrong shows the grouped lines; every raw stop and pick-up is behind a collapsed toggle', () => {
  const wrong = wrongHtml({ wrong: [{ cause: 'watchman', count: 2, times: [], text: 'Planned kills by the watchman (chaos): 2, every one resumed' }], interruptions: [{ text: 'process stopped' }, { text: 'picked up again' }] }, []);
  assert.match(wrong, /^<li>Planned kills by the watchman \(chaos\): 2, every one resumed<\/li>/);
  assert.match(wrong, /<details class="full" data-key="[^"]*"><summary>every stop and pick-up \(2\)<\/summary><pre class="err">process stopped\npicked up again<\/pre>/);
  assert.match(wrongHtml({}, []), /Nothing has gone wrong so far/);
});

test('a "full error" the reader opened stays open when the page redraws', () => {
  const report = oldReport();
  assert.match(wrongHtml(report, [trace]), /<details class="full"[^>]* open>/);
});

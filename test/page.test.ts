import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bombsHtml, dismissedHtml, shortened, wrongHtml } from '../web/page.js';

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

test('dismissed failures show one row per repo and file; the earliest date\'s commands are behind a collapsed toggle', () => {
  const at = (date: string) => ({ repo: 'expressjs/session', file: 'test/session.js', date: `${date}T00:00:00.000Z`, testIds: ['a'], nodeCommand: `node ${date}`, faketimeCommand: `faketime ${date}` });
  const html = dismissedHtml({ dismissed: [at('2038-01-19'), at('2027-01-01'), at('2030-01-01')] }, []);
  assert.equal(html.match(/<li>/g)?.length, 1);
  assert.match(html, /checked at 2027-01-01, 2030-01-01, 2038-01-19 · 1 test</);
  assert.match(html, /<details class="full" data-key="[^"]*"><summary>commands \(2027-01-01\)<\/summary><pre class="err">Node offset: node 2027-01-01\nlibfaketime: faketime 2027-01-01<\/pre><\/details>/);
  assert.doesNotMatch(html, /node 2038/);
  assert.match(dismissedHtml({}, []), /No failure was dismissed/);
});

test('a "full error" the reader opened stays open when the page redraws', () => {
  const report = oldReport();
  assert.match(wrongHtml(report, [trace]), /<details class="full"[^>]* open>/);
});

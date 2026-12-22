// What web/index.html shows, as HTML strings from a report (GET /api/report); no DOM here, so tests can render it.
import { withDetail } from './brief.js';
import { dismissedFiles } from './dismissed.js';

// Helsinki is UTC+2 in December: sunset 15:13 is 13:13 UTC, sunrise 09:24 is 07:24 UTC.
export const SUNSET = Date.parse('2026-12-21T13:13:00Z');
const SUNRISE = Date.parse('2026-12-22T07:24:00Z');
const FIRST_LABEL = Date.parse('2026-12-21T14:00:00Z'); // 16:00 Helsinki
const HOUR = 3600000, DAY = 24 * HOUR;
const SHOWN_BOMBS = 8;

function esc(text) {
  return String(text == null ? '' : text).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

// One line, cut with an ellipsis; the title attribute keeps the full text.
function clip(text, line) {
  return '<span class="clip' + (line ? ' line' : '') + '" title="' + esc(text) + '">' + esc(text) + '</span>';
}

// The short form of a reason and its full text. A record from an older server has no "detail":
// its reason is the full text, so the page shortens it with the same rules as the server (web/brief.js).
export function shortened(text, detail) {
  if (detail) return { reason: String(text), detail: detail };
  return withDetail(String(text == null ? '' : text));
}

// Long text behind a collapsed toggle ("full error" unless named); one the reader opened stays open on refresh.
function fullError(detail, opened, label) {
  if (!detail) return '';
  var open = opened.indexOf(String(detail)) >= 0 ? ' open' : '';
  return '<details class="full" data-key="' + esc(detail) + '"' + open + '><summary>' + esc(label || 'full error') + '</summary><pre class="err">' + esc(detail) + '</pre></details>';
}

function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }

function longDate(iso) {
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function daysFromNow(iso) { return Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / DAY)); }

function share(time) {
  var part = (time - SUNSET) / (SUNRISE - SUNSET);
  return part < 0 || part > 1 ? null : (part * 100).toFixed(2) + '%';
}

// ---------- the data, read defensively ----------

function same(a, b) { return a.repo === b.repo && a.group === b.group; }
function fixedOf(r, bomb) { return (r.fixed || []).filter(function (f) { return same(f, bomb); })[0]; }
function refusedOf(r, bomb) { return (r.refused || []).filter(function (f) { return same(f, bomb); })[0]; }
export function merged(r) { return (r.fixed || []).filter(function (f) { return f.qualityGate === 'OK'; }); }
function bombs(r) {
  return (r.found || []).slice().sort(function (a, b) { return Date.parse(a.firstFailingDate) - Date.parse(b.firstFailingDate); });
}
function testCount(found) {
  return found.reduce(function (sum, b) { return sum + Math.max(1, (b.testIds || []).length); }, 0);
}
function distinct(list) { return list.filter(function (x, i) { return list.indexOf(x) === i; }); }

// ---------- the sentence ----------

function morningSentence(r) {
  var found = bombs(r);
  if (!found.length) return 'Overnight the crew checked ' + plural((r.repos || {}).checked || 0, 'repo') + ' and found no time bombs.';
  var repos = distinct(found.map(function (b) { return b.repo; }));
  var where = repos.length === 1 ? 'in ' + repos[0] : 'across ' + repos.length + ' repos';
  var first = found[0].firstFailingDate;
  var oneDate = found.every(function (b) { return b.firstFailingDate.slice(0, 10) === first.slice(0, 10); });
  var tests = testCount(found);
  var when = (oneDate ? (tests === 1 ? ' that breaks on ' : ' that break on ') : ', the first breaking on ') +
    longDate(first) + ', ' + plural(daysFromNow(first), 'day') + ' from now';
  var fixed = r.fixed || [];
  var fixes = !fixed.length ? '. None were fixed tonight.'
    : fixed.length >= found.length ? ', and fixed ' + (tests === 1 ? 'it.' : 'them.')
    : ', and fixed ' + fixed.length + ' of the ' + found.length + ' groups.';
  var gate = !fixed.length ? '' : merged(r).length === fixed.length ? " SonarQube's gate passed." : " SonarQube's gate did not pass on every fix.";
  return 'Overnight the crew found ' + plural(tests, 'test') + ' ' + where + when + fixes + gate;
}

function nightSentence(r) {
  var soFar = 'so far it has found ' + plural((r.found || []).length, 'time bomb') + ' and merged ' + plural(merged(r).length, 'fix', 'fixes') + '.';
  if (r.current) return 'Right now the crew is on step ' + r.current.step + ' of ' + r.current.of + ' in ' + r.current.repo + '; ' + soFar;
  return 'The night shift is working through the repos; ' + soFar;
}

export function beforeNight(r) { return !r.final && Date.now() < SUNSET && !(r.log || []).length; }

export function sentence(r) {
  var now = Date.now();
  if (beforeNight(r)) return 'The night shift starts at sunset, 15:13 Helsinki time.';
  if (!r.final && now < SUNRISE) return nightSentence(r);
  return morningSentence(r);
}

// ---------- the night bar ----------

export function nightHtml(ticks) {
  var html = '<div class="sky"></div>';
  for (var i = 0; i < 9; i++) {
    var at = share(FIRST_LABEL + i * 2 * HOUR);
    var hour = (16 + i * 2) % 24;
    if (at) html += '<span class="hour" style="left:' + at + '">' + (hour < 10 ? '0' : '') + hour + '</span>';
  }
  (ticks || []).forEach(function (tick) {
    var left = tick.kind === 'refused' ? null : share(Date.parse(tick.ts));
    if (left) html += '<span class="tick ' + esc(tick.kind) + '" title="' + esc(tick.kind) + '" style="left:' + left + '"></span>';
  });
  var now = share(Date.now());
  if (now) html += '<span class="now" title="now" style="left:' + now + '"></span>';
  return html;
}

// ---------- time bombs ----------

function status(r, bomb, opened) {
  var fixed = fixedOf(r, bomb);
  if (fixed) return fixed.qualityGate === 'OK' ? '<span class="green">Fixed · gate passed</span>' : 'Fixed · gate ' + esc(fixed.qualityGate || 'not known');
  var refused = refusedOf(r, bomb);
  if (refused) {
    var why = refused.reason ? shortened(refused.reason, refused.detail) : { detail: refused.detail };
    return '<span class="red">Refused: ' + esc(refused.rule || 'quality gate') + '</span>' +
      (why.reason ? '<div class="muted">' + esc(why.reason) + '</div>' : '') + fullError(why.detail, opened);
  }
  var waiting = !r.final && bomb.tonight !== false;
  return '<span class="muted">' + (waiting ? 'Found, fix in progress' : 'Found, not fixed tonight') + '</span>';
}

function links(r, bomb) {
  var decided = fixedOf(r, bomb) || refusedOf(r, bomb) || {};
  var html = '';
  if (decided.pr && decided.pr.url) html += '<a href="' + esc(decided.pr.url) + '">pull request</a>';
  if (decided.sonarProject) html += '<a href="' + esc(decided.sonarProject) + '">SonarQube</a>';
  var files = (decided.files || []).map(function (f) { return f.path + ' +' + Number(f.added) + ' -' + Number(f.removed); }).join(', ');
  var detail = (files ? '<div class="muted">' + clip('changed ' + files, true) + '</div>' : '') + (decided.gatePath ? '<div class="muted">' + clip(decided.gatePath, true) + '</div>' : '');
  return (html ? '<div class="links">' + html + '</div>' : '') + detail;
}

function bombRow(r, bomb, opened) {
  var file = String(bomb.group).split('@')[0];
  return '<li class="bomb"><div class="what clip line" title="' + esc(bomb.repo + ' ' + file) + '"><b>' + esc(bomb.repo) + '</b> <span class="muted">' + esc(file) + '</span></div>' +
    '<div class="when muted">breaks on ' + esc(longDate(bomb.firstFailingDate)) + ' · ' + esc(plural(bomb.daysOfWarning, 'day')) + ' of warning</div>' +
    '<div class="status">' + status(r, bomb, opened) + '</div>' + links(r, bomb) + '</li>';
}

// The rows of the time bombs (the first few unless expanded) and how many are left out.
export function bombsHtml(r, expanded, opened) {
  var found = bombs(r);
  var shown = expanded ? found : found.slice(0, SHOWN_BOMBS);
  var html = found.length ? shown.map(function (b) { return bombRow(r, b, opened); }).join('')
    : '<li class="muted">' + (r.final ? 'No time bombs were found.' : 'None found yet.') + '</li>';
  return { html: html, hidden: found.length - shown.length };
}

// ---------- dismissed as clock-shim artifacts ----------

function day(iso) { return String(iso).slice(0, 10); }

// One row per repo and test file: the dates checked, its tests, and the earliest date's two commands behind a toggle.
function dismissedRow(d, opened) {
  var file = d.file || 'the suite';
  var commands = 'Node offset: ' + d.nodeCommand + '\nlibfaketime: ' + d.faketimeCommand;
  return '<li><div class="clip line" title="' + esc(d.repo + ' ' + file) + '"><b>' + esc(d.repo) + '</b> <span class="muted">' + esc(file) + '</span></div>' +
    '<div class="muted small">checked at ' + esc(d.dates.map(day).join(', ')) + ' · ' + esc(plural(d.testIds.length, 'test')) + (d.reason ? ' · ' + esc(d.reason) : '') + '</div>' +
    fullError(commands, opened, 'commands (' + day(d.dates[0]) + ')') + '</li>';
}

export function dismissedHtml(r, opened) {
  var items = (r.dismissed || []).filter(function (d) { return d && d.repo && d.date && d.nodeCommand && d.faketimeCommand; });
  var files = dismissedFiles(items);
  return files.length ? files.map(function (d) { return dismissedRow(d, opened); }).join('')
    : '<li class="muted">No failure was dismissed as a clock-shim artifact.</li>';
}

// ---------- what went wrong ----------

// Each line: its HTML (short text, long names clipped) and the full error, if any, for the toggle.
function said(text, detail) {
  var short = shortened(text, detail);
  return { html: esc(short.reason), detail: short.detail };
}

function wrongLines(r) {
  var lines = (r.interruptions || []).map(function (i) { return typeof i === 'string' ? said(i) : said(i.text, i.detail); });
  var repos = r.repos || {};
  var broke = r.broke || {};
  (repos.cannotRun || []).forEach(function (c) {
    var why = shortened(c.reason, c.detail);
    lines.push({ html: esc(c.repo + ': its suite cannot run here (' + why.reason + ')'), detail: why.detail });
  });
  (repos.failed || []).forEach(function (repo) { lines.push(said(repo + ': stopped on an error')); });
  if (r.final) (repos.unfinished || []).forEach(function (repo) { lines.push(said(repo + ': not finished by sunrise')); });
  (r.refused || []).forEach(function (f) {
    var why = shortened(f.reason || f.rule || 'no reason given', f.detail);
    lines.push({ html: 'Refused a fix for ' + esc(f.repo) + ' ' + clip(f.group) + ': ' + esc(why.reason), detail: why.detail });
  });
  (broke.flaky || []).forEach(function (f) { lines.push({ html: 'Flaky test dropped: ' + esc(f.repo) + ' ' + clip(f.testId) }); });
  if (broke.modelFallbacks) lines.push(said(plural(broke.modelFallbacks, 'model answer') + ' replaced by a code fallback'));
  if (broke.repeatedSteps) lines.push(said(plural(broke.repeatedSteps, 'step') + ' ran twice after a crash'));
  if (r.unreadableRecords) lines.push(said(plural(r.unreadableRecords, 'record') + ' the report could not read (skipped)'));
  if (r.error) {
    var error = shortened(r.error, r.detail);
    lines.push({ html: esc('The morning report could not be written in full: ' + error.reason), detail: error.detail });
  }
  return lines;
}

export function wrongHtml(r, opened) {
  var lines = wrongLines(r);
  return lines.length ? lines.map(function (l) { return '<li>' + l.html + fullError(l.detail, opened) + '</li>'; }).join('')
    : '<li>Nothing has gone wrong' + (r.final ? ' tonight.' : ' so far.') + '</li>';
}

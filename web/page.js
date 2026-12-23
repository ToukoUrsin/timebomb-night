// What web/index.html shows, as HTML strings from a report (GET /api/report); no DOM here, so tests can render it.
import { withDetail } from './brief.js';
import { bombList, fixLine, glance, glanceLines, mergedFixes, soonestBomb } from './summary.js';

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

function share(time) {
  var part = (time - SUNSET) / (SUNRISE - SUNSET);
  return part < 0 || part > 1 ? null : (part * 100).toFixed(2) + '%';
}

// ---------- the data, read defensively ----------

export var merged = mergedFixes;

/** The time bombs counted as "At a glance" counts them: confirmed and not dismissed. */
export function bombCount(r) { return glance(r).confirmed; }

// ---------- the sentence ----------

var NIGHT_WORDS = ['two', 'three', 'four', 'five', 'six', 'seven'];

// The nights the run spanned: one per sunset from the first night's to the report.
function nightsRun(r) {
  var end = Date.parse(r.generatedAt);
  return end > SUNSET ? Math.floor((end - SUNSET) / DAY) + 1 : 1;
}

function overNights(r) {
  var n = nightsRun(r);
  return n === 1 ? 'Overnight' : 'Over ' + (NIGHT_WORDS[n - 2] || n) + ' nights';
}

// Whole days of warning, never negative: from when the group was found, as the crew recorded it; for a group with no
// such record, from the report's time once the run is over, else from now.
function warningDays(r, bomb) {
  if (typeof bomb.daysOfWarning === 'number') return Math.max(0, bomb.daysOfWarning);
  var from = (r.final && Date.parse(r.generatedAt)) || Date.now();
  return Math.max(0, Math.floor((Date.parse(bomb.firstFailingDate) - from) / DAY));
}

// The confirmed, not dismissed group that fails first, or nothing when there is none.
function soonestSentence(r) {
  var bomb = soonestBomb(r);
  if (!bomb) return '';
  return ' The soonest, in ' + bomb.repo + ', breaks on ' + longDate(bomb.firstFailingDate) + ', with ' + plural(warningDays(r, bomb), 'day') + ' of warning.';
}

function mergedPart(g) {
  return g.merged.length ? 'merged ' + plural(g.merged.length, 'fix', 'fixes') + " through SonarQube's quality gate" : 'merged no fixes';
}

// After the run: the same counts as "At a glance", in the past tense.
function morningSentence(r) {
  var g = glance(r);
  var over = overNights(r) + ' the crew ';
  if (!g.confirmed) return over + 'checked ' + plural((r.repos || {}).checked || 0, 'repo') + ' and confirmed no time bombs.';
  return over + 'confirmed ' + plural(g.confirmed, 'time bomb') + ' in ' + plural(g.confirmedRepos, 'repo') + ' and ' + mergedPart(g) + '.' + soonestSentence(r);
}

// While the run goes on, through the night and the day after: what it is doing and the counts so far.
function nightSentence(r) {
  var g = glance(r);
  var soFar = 'so far it has confirmed ' + plural(g.confirmed, 'time bomb') + ' and merged ' + plural(g.merged.length, 'fix', 'fixes') + '.';
  var doing = r.current ? 'Right now the crew is on step ' + r.current.step + ' of ' + r.current.of + ' in ' + r.current.repo : 'The crew is working through the repos';
  return doing + '; ' + soFar + soonestSentence(r);
}

export function beforeNight(r) { return !r.final && Date.now() < SUNSET && !(r.log || []).length; }

/** The headline: before sunset, while the run goes on, or once it is over (the report is final). */
export function sentence(r) {
  if (beforeNight(r)) return 'The night shift starts at sunset, 15:13 Helsinki time.';
  return r.final ? morningSentence(r) : nightSentence(r);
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

// ---------- at a glance ----------

// The top section: one line per count from the report, its items (pull request links, reasons) after it.
export function glanceHtml(r) {
  return glanceLines(r).map(function (line) {
    var items = line.items.map(function (item) { return item.url ? '<a href="' + esc(item.url) + '">' + esc(item.text) + '</a>' : clip(item.text); });
    return '<li><b>' + esc(line.head) + '</b>' + (items.length ? '<div class="muted small">' + items.join('<br>') + '</div>' : '') + '</li>';
  }).join('');
}

// ---------- time bombs ----------

function day(iso) { return String(iso).slice(0, 10); }

function status(r, item, opened) {
  var d = item.decision;
  if (item.kind === 'merged') return '<span class="green">Merged · SonarQube gate ' + esc(d.qualityGate) + '</span>';
  if (item.kind === 'fixed') return 'Fixed · SonarQube gate ' + esc(d.qualityGate || 'not known');
  if (item.kind === 'refused') {
    var why = d.reason ? shortened(d.reason, d.detail) : { detail: d.detail };
    return '<span class="red">Refused: ' + esc(d.rule || 'quality gate') + '</span>' +
      (why.reason ? '<div class="muted">' + esc(why.reason) + '</div>' : '') + fullError(why.detail, opened);
  }
  if (item.kind === 'dismissed') return '<span class="muted">Dismissed: ' + esc(item.dismissed.reason || 'not a dated time bomb') + '</span>';
  var waiting = !r.final && item.bomb.tonight !== false;
  return '<span class="muted">' + (waiting ? 'Found, fix in progress' : 'Found, not fixed tonight') + '</span>';
}

function links(item, opened) {
  if (item.kind === 'dismissed') {
    var d = item.dismissed;
    return fullError('Node offset: ' + d.nodeCommand + '\nlibfaketime: ' + d.faketimeCommand, opened, 'commands (' + day(d.dates[0]) + ')');
  }
  var decided = item.decision || {};
  var html = '';
  if (decided.pr && decided.pr.url) html += '<a href="' + esc(decided.pr.url) + '">pull request</a>';
  if (decided.sonarProject) html += '<a href="' + esc(decided.sonarProject) + '">SonarQube</a>';
  var kind = fixLine(decided);
  return (html ? '<div class="links">' + html + '</div>' : '') + (kind ? '<div class="muted">' + clip(kind, true) + '</div>' : '');
}

function bombRow(r, item, opened) {
  var file = String(item.group).split('@')[0];
  var when = item.kind === 'dismissed' ? 'checked at ' + item.dismissed.dates.map(day).join(', ')
    : 'first fails ' + longDate(item.firstFailingDate) + ' · ' + plural(item.daysOfWarning, 'day') + ' of warning';
  return '<li class="bomb ' + item.kind + '"><div class="what clip line" title="' + esc(item.repo + ' ' + file) + '"><b>' + esc(item.repo) + '</b> <span class="muted">' + esc(file) + '</span></div>' +
    '<div class="when muted">' + esc(when) + '</div>' +
    '<div class="status">' + status(r, item, opened) + '</div>' + links(item, opened) + '</li>';
}

// The rows of the time bombs, merged first, then other fixes, refused, the rest found and the dismissed (the first few
// unless expanded), and how many are left out.
export function bombsHtml(r, expanded, opened) {
  var items = bombList(r);
  var shown = expanded ? items : items.slice(0, SHOWN_BOMBS);
  var html = items.length ? shown.map(function (item) { return bombRow(r, item, opened); }).join('')
    : '<li class="muted">' + (r.final ? 'No time bombs were found.' : 'None found yet.') + '</li>';
  return { html: html, hidden: items.length - shown.length };
}

// ---------- what went wrong ----------

// Each line: its HTML (short text, long names clipped) and the full error, if any, for the toggle.
function said(text, detail) {
  var short = shortened(text, detail);
  return { html: esc(short.reason), detail: short.detail };
}

function wrongLines(r) {
  var lines = (r.wrong || []).map(function (g) { return said(g.text); });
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

// Every stop and pick-up as it was logged, behind a collapsed toggle under the grouped lines.
function rawInterruptions(r, opened) {
  var raw = (r.interruptions || []).map(function (i) { return typeof i === 'string' ? i : i.detail || i.text; });
  return raw.length ? '<li>' + fullError(raw.join('\n'), opened, 'every stop and pick-up (' + raw.length + ')') + '</li>' : '';
}

export function wrongHtml(r, opened) {
  var lines = wrongLines(r);
  var html = lines.map(function (l) { return '<li>' + l.html + fullError(l.detail, opened) + '</li>'; }).join('') + rawInterruptions(r, opened);
  return html || '<li>Nothing has gone wrong' + (r.final ? ' tonight.' : ' so far.') + '</li>';
}

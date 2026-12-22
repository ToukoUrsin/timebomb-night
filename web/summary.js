// The night at a glance and the time bombs in reading order, from a report (runs/report.json or GET /api/report).
// Plain JavaScript so the morning report (src/report.ts) and the page (web/page.js) count and order alike.
import { dismissedFiles } from './dismissed.js';

var DAY = 24 * 3600000;
/** The order of the time bombs list: merged fixes, other fixes, refusals, the rest found, then the dismissed. */
var ORDER = ['merged', 'fixed', 'refused', 'found', 'dismissed'];

function same(a, b) { return a.repo === b.repo && a.group === b.group; }
function find(list, bomb) { return (list || []).filter(function (x) { return same(x, bomb); })[0]; }
function isClockSensitive(reason) { return /^clock-sensitive/.test(reason || ''); }
/** The dismissed failures per repo, file and reason; a record cut short (no date or commands) is left out. */
function dismissedOf(r) {
  return dismissedFiles((r.dismissed || []).filter(function (d) { return d && d.repo && d.date && d.nodeCommand && d.faketimeCommand; }));
}

/** Fixes whose SonarQube quality gate passed. */
export function mergedFixes(r) { return (r.fixed || []).filter(function (f) { return f.qualityGate === 'OK'; }); }

/** The kind of fix in one line: the files changed, else which suite checks the gate ran. */
export function fixLine(fix) {
  var files = (fix.files || []).map(function (f) { return f.path + ' +' + Number(f.added) + ' -' + Number(f.removed); }).join(', ');
  return files ? 'changed ' + files : fix.gatePath || '';
}

function decidedItem(r, bomb) {
  var fixed = find(r.fixed, bomb);
  if (fixed) return { kind: fixed.qualityGate === 'OK' ? 'merged' : 'fixed', decision: fixed };
  var refused = find(r.refused, bomb);
  return refused ? { kind: 'refused', decision: refused } : { kind: 'found' };
}

function dismissedItem(d, generatedAt) {
  var from = Date.parse(generatedAt) || Date.now();
  var days = Math.max(0, Math.floor((Date.parse(d.dates[0]) - from) / DAY));
  return { kind: 'dismissed', repo: d.repo, group: d.file || 'the suite', firstFailingDate: d.dates[0], daysOfWarning: days, dismissed: d };
}

/**
 * Every time bomb and dismissed failure in reading order, each kind nearest date first. An item: its kind
 * ("merged", "fixed", "refused", "found", "dismissed"), repo, group, first failing date, days of warning, the
 * fix or refusal record as `decision`, and the dismissed row (web/dismissed.js) as `dismissed`.
 * @returns {Array<{ kind: string, repo: string, group: string, firstFailingDate: string, daysOfWarning: number, bomb?: any, decision?: any, dismissed?: any }>}
 */
export function bombList(r) {
  var found = (r.found || []).map(function (b) {
    var item = decidedItem(r, b);
    return { kind: item.kind, repo: b.repo, group: b.group, firstFailingDate: b.firstFailingDate, daysOfWarning: b.daysOfWarning, bomb: b, decision: item.decision };
  });
  var dismissed = dismissedOf(r).map(function (d) { return dismissedItem(d, r.generatedAt); });
  return found.concat(dismissed).sort(function (a, b) {
    return ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || Date.parse(a.firstFailingDate) - Date.parse(b.firstFailingDate);
  });
}

/**
 * The top of the report: confirmed time bombs and their repos, merged fixes with their pull requests, dismissed
 * false alarms by kind (one per repo, file and reason), refusals with their reasons and repos that could not be set up.
 */
export function glance(r) {
  var confirmed = (r.found || []).filter(function (b) { return !b.unconfirmed; });
  var dismissed = dismissedOf(r);
  var clockSensitive = dismissed.filter(function (d) { return isClockSensitive(d.reason); }).length;
  return {
    confirmed: confirmed.length,
    confirmedRepos: confirmed.map(function (b) { return b.repo; }).filter(function (x, i, all) { return all.indexOf(x) === i; }).length,
    merged: mergedFixes(r).map(function (f) { return { repo: f.repo, group: f.group, url: (f.pr && f.pr.url) || null }; }),
    dismissed: { total: dismissed.length, shimArtifacts: dismissed.length - clockSensitive, clockSensitive: clockSensitive },
    refused: (r.refused || []).map(function (f) { return { repo: f.repo, group: f.group, reason: f.reason || f.rule || 'no reason given', detail: f.detail }; }),
    couldNotSetUp: ((r.repos || {}).couldNotSetUp || []).map(function (c) { return { repo: c.repo, reason: c.reason }; }),
  };
}

function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }

/**
 * The top section as lines for the page and the markdown alike: each line a plain-text head and its items, an item
 * being text with an optional link (`url`).
 * @returns {Array<{ head: string, items: Array<{ text: string, url?: string | null }> }>}
 */
export function glanceLines(r) {
  var g = glance(r);
  var d = g.dismissed;
  return [
    { head: plural(g.confirmed, 'time bomb') + ' confirmed in ' + plural(g.confirmedRepos, 'repo'), items: [] },
    { head: plural(g.merged.length, 'fix', 'fixes') + ' merged', items: g.merged.map(function (m) { return { text: m.repo + ' ' + m.group, url: m.url }; }) },
    { head: plural(d.total, 'false alarm') + ' dismissed (' + d.shimArtifacts + ' clock-shim artifacts, ' + d.clockSensitive + ' clock-sensitive)', items: [] },
    { head: plural(g.refused.length, 'fix', 'fixes') + ' refused', items: g.refused.map(function (f) { return { text: f.repo + ' ' + f.group + ': ' + f.reason }; }) },
    { head: plural(g.couldNotSetUp.length, 'repo') + ' could not be set up', items: g.couldNotSetUp.map(function (c) { return { text: c.repo + ' (' + c.reason + ')' }; }) },
  ];
}

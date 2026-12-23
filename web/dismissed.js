// Dismissed failures grouped per repo and test file. report.json keeps one record per repo, file and date; the
// morning report and the page show one row per repo and file: the dates it was checked at, its tests, and the
// commands of the earliest date. Plain JavaScript so the server (src/report.ts) and the page (web/page.js) group alike.

/** The test file of a group id: "test/session.js@2027-01-01" is "test/session.js". */
export function groupFile(group) {
  return group.replace(/@\d{4}-\d{2}-\d{2}$/, '');
}

/** True when a dismissal of the bomb's repo and test file covers the group: a dismissed file has no time bomb. */
export function isDismissedGroup(dismissed, bomb) {
  var file = groupFile(bomb.group);
  return (dismissed || []).some(function (d) { return d && d.repo === bomb.repo && d.file === file; });
}

/**
 * The one rule every count and table of dismissed false alarms uses: one row per repo, test file and reason (a
 * clock-shim artifact and a clock-sensitive test in one file are two rows); a record cut short (no repo or date) is left out.
 * @param {Array<{ repo: string, file: string, date: string, testIds?: string[], nodeCommand: string, faketimeCommand: string, reason?: string }>} items
 * @returns {Array<{ repo: string, file: string, dates: string[], testIds: string[], nodeCommand: string, faketimeCommand: string, reason: string }>}
 */
export function dismissedFiles(items) {
  var groups = new Map();
  items.filter(function (d) { return d && d.repo && d.date && typeof d.file === 'string'; }).sort(function (a, b) { return Date.parse(a.date) - Date.parse(b.date); }).forEach(function (item) {
    var reason = item.reason || '';
    var key = item.repo + '\n' + item.file + '\n' + reason;
    var group = groups.get(key) || { repo: item.repo, file: item.file, dates: [], testIds: [], nodeCommand: item.nodeCommand, faketimeCommand: item.faketimeCommand, reason: reason };
    group.dates.push(item.date);
    (item.testIds || []).forEach(function (id) { if (group.testIds.indexOf(id) < 0) group.testIds.push(id); });
    groups.set(key, group);
  });
  return Array.from(groups.values());
}

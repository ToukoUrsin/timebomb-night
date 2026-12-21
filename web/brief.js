// The short form of an error for people: one line of at most 160 characters, the most telling part of it.
// The full text stays in report.json ("detail") and in the runs/ logs.
// Plain JavaScript so the page (web/index.html) and the server (src/brief.ts) share the same rules.

export const BRIEF_LENGTH = 160;

/** Where the noise of a stack trace or a tool's log starts in a line. */
const NOISE = /(?:^|\s)(?:at [\w$.<>]+ ?\(|Traceback \(|npm (?:error|ERR!)|\[(?:ERROR|INFO|WARN(?:ING)?|DEBUG)\]|Caused by:)/;
const JAVA_CLASS = /^(?:[a-z_$][\w$]*\.)+([\w$]+(?:Exception|Error)\b)/;
const EXCEPTION_LINE = /^(?:[\w$]+\.)*[\w$]*(?:Error|Exception|Exit|Interrupt)\b(?::|$)/;
const FRAME = /^(?:at [\w$.<>]+[ (]|File ".*", line \d+|\.\.\. \d+ more)/;
const NPM_LINE = /^npm (?:error|ERR!)\s*/;
const NPM_CODE = /npm (?:error|ERR!) (code \S+)/;
const NPM_FIELD = /^npm (?:error|ERR!)\s*(?:code|errno|syscall|path|dest|A complete log|$)/;

/** The lines of an error, also when they were joined with " | " into one. */
const linesOf = (text) => text.split(/\r?\n| \| /).map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);

/** "Caused by: org.x.FooException: msg" as "FooException: msg"; the last cause is the root one. */
function causedBy(lines) {
  const cause = lines.findLast((line) => line.startsWith('Caused by:'));
  return cause?.slice('Caused by:'.length).trim().replace(JAVA_CLASS, '$1');
}

function firstError(lines) {
  const line = lines.find((l) => l.includes('[ERROR]'));
  return line?.slice(line.indexOf('[ERROR]') + '[ERROR]'.length).trim() || undefined;
}

/** "npm error code E404: <its first message line>". */
function npmError(lines) {
  const at = lines.findIndex((line) => NPM_CODE.test(line));
  if (at < 0) return undefined;
  const code = NPM_CODE.exec(lines[at])?.[1];
  const message = lines.slice(at + 1).find((line) => NPM_LINE.test(line) && !NPM_FIELD.test(line));
  return message ? `npm error ${code}: ${message.replace(NPM_LINE, '')}` : `npm error ${code}`;
}

/** The last exception line, as Python prints it at the end of a traceback. */
const lastException = (lines) => lines.findLast((line) => EXCEPTION_LINE.test(line))?.replace(JAVA_CLASS, '$1');

/** The text before the noise starts: what was being done, e.g. "sonar-scanner failed (exit 1)". */
function leadOf(first) {
  const noise = NOISE.exec(first);
  return (noise ? first.slice(0, noise.index) : first).replace(/[\s:;,|-]+$/, '');
}

function clamp(text, max) {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/**
 * The short, one-line form of `text` (an error, a refusal reason, a log line) for the page and the report.
 * @param {string} text
 * @param {number} [max]
 * @returns {string}
 */
export function brief(text, max = BRIEF_LENGTH) {
  const lines = linesOf(text);
  if (lines.length <= 1 && text.length <= max) return lines[0] ?? '';
  const telling = causedBy(lines) ?? firstError(lines) ?? npmError(lines) ?? lastException(lines);
  const lead = leadOf(lines[0]);
  if (!telling) return clamp(lead || lines.find((line) => !FRAME.test(line)) || lines[0], max);
  return clamp(lead && !lead.includes(telling) ? `${lead}: ${telling}` : telling, max);
}

/**
 * `{ reason, detail }`: the short form, and the full text only when it says more than the short one.
 * @param {string} text
 * @returns {{ reason: string, detail?: string }}
 */
export function withDetail(text) {
  const reason = brief(text);
  return reason === text ? { reason } : { reason, detail: text };
}

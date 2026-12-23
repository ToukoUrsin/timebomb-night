// The public page, its scripts and its JSON (GET /, /page.js, /brief.js, /dismissed.js, /api/report, /api/events, /healthz), plus a model shim for Tirion
// in the container that only answers this machine (GET /v1/models, POST /v1/chat/completions, POST /v1/responses),
// and a SonarQube MCP proxy for Tirion (GET/POST /mcp/sonarqube) that adds our token, so Tirion never holds it.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { withDetail } from './brief.ts';
import { CREW_STEPS } from './crew.ts';
import { Ledger, readJson } from './ledger.ts';
import { formatLine, type LogEvent } from './log.ts';
import { collectReport, readEvents, reportData } from './report.ts';

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const LOG_LINES = 50;
/**
 * The page's scripts: what it shows (page.js), and what it shares with the server: the short form of an error (brief.js),
 * the dismissed failures per file (dismissed.js), and the top section and the order of the time bombs (summary.js).
 */
const JS = 'text/javascript; charset=utf-8';
/** The only files served from web/, by exact request path; the file name never comes from the request. */
const WEB_FILES = new Map<string, { file: string; type: string }>([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/page.js', { file: 'page.js', type: JS }],
  ['/brief.js', { file: 'brief.js', type: JS }],
  ['/dismissed.js', { file: 'dismissed.js', type: JS }],
  ['/summary.js', { file: 'summary.js', type: JS }],
]);
/** Sonar's hosted SonarQube MCP Server (JSON-RPC over HTTP); SONAR_MCP_URL overrides it. */
export const SONAR_MCP_URL = 'https://api.sonarcloud.io/mcp';
/** The MCP request headers passed on; the session and protocol headers keep one MCP session across requests. */
const MCP_REQUEST_HEADERS = ['mcp-session-id', 'mcp-protocol-version', 'accept', 'content-type'];

export interface ServerOptions {
  /** Where state/ and runs/ live (DATA_DIR). */
  root: string;
  env: NodeJS.ProcessEnv;
  now?: () => Date;
}

export type TickKind = 'found' | 'merged' | 'refused' | 'crash' | 'resume';

/** The night bar's ticks: one per bomb find, fix decision, crash and resume. */
export function eventTicks(events: LogEvent[]): Array<{ ts: string; kind: TickKind }> {
  const kind = (event: LogEvent): TickKind | undefined => {
    const data = event.data ?? {};
    if (data.event === 'step.finished' && data.step === 'traveller' && /fail (at|from)/.test(event.message)) return 'found';
    if (event.role === 'gatekeeper' && data.status === 'fixed') return 'merged';
    if (event.role === 'gatekeeper' && data.status === 'refused') return 'refused';
    if (data.event === 'stopped' || data.event === 'failed' || data.event === 'gave-up') return 'crash';
    if (data.event === 'picked-up' || data.event === 'resume') return 'resume';
    return undefined;
  };
  return events.flatMap((event) => {
    const found = kind(event);
    return found ? [{ ts: event.ts, kind: found }] : [];
  });
}

/** Events for "what went wrong": stops, where the crew picked up again, give-ups and report errors. */
const INTERRUPTIONS = new Set(['stopped', 'picked-up', 'gave-up', 'report.error']);

/** An interruption's line for the page: its short form as text, the full line as its detail. */
function interruption(line: string): { text: string; detail?: string } {
  const { reason, detail } = withDetail(line);
  return { text: reason, ...(detail && { detail }) };
}

/** What the written runs/report.json adds to the numbers: its opening, and its error when only a minimal one was written. */
const wordsOf = ({ opening, error, detail }: Record<string, unknown>) => ({ opening, error, detail });

/**
 * What the page shows: the numbers built exactly as the report command builds them (src/report.ts reportData), so a
 * stale report.json never shows; the written report adds only its opening (and error), and marks the report final.
 */
export function liveReport(root: string, now: Date): Record<string, unknown> {
  const [stateDir, runsDir] = [join(root, 'state'), join(root, 'runs')];
  const ledger = new Ledger({ dir: stateDir });
  const events = readEvents(join(runsDir, 'events.jsonl'));
  const running = ledger.jobs().find((job) => job.status === 'running');
  const written = readJson<Record<string, unknown> | undefined>(join(runsDir, 'report.json'), undefined);
  return {
    ...(reportData(stateDir, runsDir, events, now) ?? collectReport(ledger, events, now)),
    ...(written && wordsOf(written)),
    current: running ? { repo: running.repo, step: running.step, of: CREW_STEPS.length } : null,
    ticks: eventTicks(events),
    log: events.slice(-LOG_LINES).map(formatLine),
    interruptions: events.filter((event) => INTERRUPTIONS.has(String(event.data?.event))).map((event) => interruption(formatLine(event))),
    final: written !== undefined,
  };
}

/** Event lines from line number `since` on, and the number to ask from next time. */
export function eventsSince(root: string, since: number): { next: number; events: LogEvent[] } {
  const events = readEvents(join(root, 'runs', 'events.jsonl'));
  return { next: events.length, events: events.slice(since) };
}

const IPV4_MAPPED = '::ffff:';

/** Loopback, also as an IPv4-mapped IPv6 address. */
export function isLocal(address: string | undefined): boolean {
  const ipv4 = address?.startsWith(IPV4_MAPPED) ? address.slice(IPV4_MAPPED.length) : address;
  return ipv4 === '127.0.0.1' || address === '::1';
}

function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (url[end - 1] === '/') end--;
  return url.slice(0, end);
}

function send(res: ServerResponse, status: number, body: string, type = 'application/json; charset=utf-8'): void {
  res.writeHead(status, body ? { 'content-type': type } : {});
  res.end(body);
}

const sendJson = (res: ServerResponse, value: unknown) => send(res, 200, JSON.stringify(value));

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** POST /v1/chat/completions to the relay with our key; the answer, streamed or not, passes straight through. */
async function relay(req: IncomingMessage, res: ServerResponse, env: NodeJS.ProcessEnv): Promise<void> {
  if (!env.RELAY_BASE_URL) return send(res, 503, JSON.stringify({ error: 'RELAY_BASE_URL is not set' }));
  const upstream = await fetch(`${withoutTrailingSlashes(env.RELAY_BASE_URL)}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${env.RELAY_KEY ?? ''}` },
    body: await readBody(req),
  });
  return passThrough(res, upstream);
}

/** The upstream status, content type and `headers`, then its body as it arrives (JSON or text/event-stream). */
async function passThrough(res: ServerResponse, upstream: Response, headers: string[] = []): Promise<void> {
  const copied = headers.flatMap((name) => {
    const value = upstream.headers.get(name);
    return value ? [[name, value]] : [];
  });
  res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json', ...Object.fromEntries(copied) });
  if (!upstream.body) return void res.end();
  // A client that hangs up mid-stream aborts the upstream request; that is not our error.
  await pipeline(Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream), res).catch(() => res.destroy());
}

/** Answers 403 to anyone but this machine; true when it did. */
function refuseRemote(req: IncomingMessage, res: ServerResponse): boolean {
  if (isLocal(req.socket.remoteAddress)) return false;
  send(res, 403, JSON.stringify({ error: 'only for this machine' }));
  return true;
}

/** GET/POST /mcp/sonarqube to Sonar's MCP server with SONAR_TOKEN added; the MCP session headers travel both ways. */
async function sonarMcp(req: IncomingMessage, res: ServerResponse, env: NodeJS.ProcessEnv): Promise<void> {
  if (refuseRemote(req, res)) return;
  if (req.method !== 'GET' && req.method !== 'POST') return send(res, 405, '');
  if (!env.SONAR_TOKEN) return send(res, 503, JSON.stringify({ error: 'SONAR_TOKEN is not set' }));
  const headers: Record<string, string> = { authorization: `Bearer ${env.SONAR_TOKEN}` };
  for (const name of MCP_REQUEST_HEADERS) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  const aborted = new AbortController();
  res.on('close', () => aborted.abort());
  const body = req.method === 'POST' ? await readBody(req) : undefined;
  const upstream = await fetch(env.SONAR_MCP_URL || SONAR_MCP_URL, { method: req.method, headers, body, signal: aborted.signal });
  return passThrough(res, upstream, ['mcp-session-id']);
}

async function modelShim(req: IncomingMessage, res: ServerResponse, path: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (refuseRemote(req, res)) return;
  if (req.method === 'GET' && path === '/v1/models') {
    return sendJson(res, { object: 'list', data: [{ id: env.OMEGA_MODEL ?? '', object: 'model' }] });
  }
  if (req.method === 'POST' && path === '/v1/chat/completions') return relay(req, res, env);
  send(res, 404, '');
}

async function route(req: IncomingMessage, res: ServerResponse, options: ServerOptions): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;
  if (path.startsWith('/v1/')) return modelShim(req, res, path, options.env);
  if (path === '/mcp/sonarqube') return sonarMcp(req, res, options.env);
  if (req.method !== 'GET') return send(res, 405, '');
  const web = WEB_FILES.get(path);
  if (web) return send(res, 200, readFileSync(join(WEB_DIR, web.file), 'utf8'), web.type);
  if (path === '/healthz') return send(res, 200, 'ok\n', 'text/plain');
  if (path === '/api/report') return sendJson(res, liveReport(options.root, (options.now ?? (() => new Date()))()));
  if (path === '/api/events') return sendJson(res, eventsSince(options.root, Math.max(0, Number(url.searchParams.get('since')) || 0)));
  send(res, 404, '');
}

export function nightServer(options: ServerOptions): Server {
  return createServer((req, res) => {
    route(req, res, options).catch((error: unknown) => {
      if (res.headersSent) return void res.destroy();
      send(res, 500, JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 8080);
  nightServer({ root: process.env.DATA_DIR ?? process.cwd(), env: process.env }).listen(port, () => console.log(`listening on ${port}`));
}

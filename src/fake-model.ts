// A local stand-in for the model endpoint (POST <url>/chat/completions, OpenAI-compatible), for `npm run try`
// when no OMEGA_BASE_URL is set. It answers with fixed plain text that contains no numbers and claims nothing.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const FAKE_MODEL = 'local-fake';
export const FAKE_ANSWER =
  'This answer comes from the local fake model, not a real one. Read the failing output for the cause. The ledger holds the facts.';

export interface FakeModel {
  /** The base URL to use as OMEGA_BASE_URL. */
  url: string;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body;
}

async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await readBody(req);
  if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    id: 'fake',
    object: 'chat.completion',
    model: FAKE_MODEL,
    choices: [{ index: 0, message: { role: 'assistant', content: FAKE_ANSWER }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }));
}

/** Start the fake model on a free port of 127.0.0.1. */
export async function startFakeModel(): Promise<FakeModel> {
  const server = createServer((req, res) => void answer(req, res));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise((done) => server.close(() => done())),
  };
}

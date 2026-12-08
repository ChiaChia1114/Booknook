import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { sendOnboardLog } from '../src/log-upload';

/** A stand-in for the cloud's log endpoint: answers each request as `answer` says for its number (1, 2, …). */
async function cloud(answer: (n: number, req: IncomingMessage, res: ServerResponse) => void): Promise<{ base: string; got: { n: number; auth?: string; filename?: string; bytes: number }[]; server: Server }> {
  const got: { n: number; auth?: string; filename?: string; bytes: number }[] = [];
  let n = 0;
  const server = createServer((req, res) => {
    const k = ++n;
    let bytes = 0;
    req.on('data', (c: Buffer) => (bytes += c.length));
    req.on('end', () => {
      got.push({ n: k, auth: req.headers.authorization, filename: req.headers['x-filename'] as string | undefined, bytes });
      answer(k, req, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, got, server };
}
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

const body = new Uint8Array(4096).map((_, i) => i % 251);

describe('the reference client sends its on-board log again while that may still get it stored', () => {
  it('after no answer (the connection cut), a 503 with Retry-After and a 500 – until it is stored', async () => {
    const c = await cloud((n, _req, res) => {
      if (n === 1) res.socket?.destroy();
      else if (n === 2) res.writeHead(503, { 'retry-after': '30' }).end('{"error":"flight_importing"}');
      else if (n === 3) res.writeHead(500).end('{"error":"internal"}');
      else res.writeHead(201, { 'content-type': 'application/json' }).end('{"flightId":"f1","attached":false,"duplicate":false}');
    });
    const waits: number[] = [];
    const lines: string[] = [];
    const r = await sendOnboardLog({ base: c.base, key: 'adk_test', filename: 'log_1.ulg', body, sleep: async (ms) => void waits.push(ms), log: (l) => lines.push(l) });
    expect(r).toEqual({ status: 201, attempts: 4, stored: true });
    // No answer: 5 s; asked for later: as it says; the cloud failing: 5 s doubled (the third try).
    expect(waits).toEqual([5000, 30_000, 20_000]);
    expect(c.got.map((g) => [g.n, g.auth, g.filename, g.bytes])).toEqual([1, 2, 3, 4].map((n) => [n, 'Bearer adk_test', 'log_1.ulg', body.length]));
    expect(lines[0]).toMatch(/^on-board log upload failed: /);
    expect(lines.at(-1)).toBe('on-board log uploaded: HTTP 201');
  });

  it('a log stored already is answered 200 (duplicate): done', async () => {
    const c = await cloud((n, _req, res) => (n === 1 ? res.socket?.destroy() : res.writeHead(200).end('{"duplicate":true}')));
    const r = await sendOnboardLog({ base: c.base, key: 'k', filename: 'a.ulg', body, sleep: async () => {} });
    expect(r).toEqual({ status: 200, attempts: 2, stored: true });
  });

  it('a refusal is final: not sent again', async () => {
    for (const status of [400, 401, 409, 413]) {
      const c = await cloud((_n, _req, res) => res.writeHead(status).end('{}'));
      const r = await sendOnboardLog({ base: c.base, key: 'k', filename: 'a.ulg', body, sleep: async () => {} });
      expect(r).toEqual({ status, attempts: 1, stored: false });
      expect(c.got).toHaveLength(1);
    }
  });

  it('gives up after its tries – none at all without a cloud – and once the client stops', async () => {
    const c = await cloud((_n, _req, res) => res.writeHead(503, { 'retry-after': '1' }).end());
    const waits: number[] = [];
    expect(await sendOnboardLog({ base: c.base, key: 'k', filename: 'a.ulg', body, sleep: async (ms) => void waits.push(ms) })).toEqual({ status: 503, attempts: 10, stored: false });
    expect(waits).toEqual(Array(9).fill(1000));
    // Nothing listening there.
    const gone = await cloud(() => {});
    const base = gone.base;
    await new Promise((r) => gone.server.close(r));
    const backoff: number[] = [];
    expect(await sendOnboardLog({ base, key: 'k', filename: 'a.ulg', body, attempts: 4, sleep: async (ms) => void backoff.push(ms) })).toEqual({ status: null, attempts: 4, stored: false });
    // 5 s, doubling, at most 60 s.
    expect(backoff).toEqual([5000, 10_000, 20_000]);
    const slow = await cloud((_n, _req, res) => res.writeHead(502).end());
    let stopped = false;
    const r = await sendOnboardLog({ base: slow.base, key: 'k', filename: 'a.ulg', body, stopped: () => stopped, sleep: async () => void (stopped = true) });
    expect(r).toEqual({ status: 502, attempts: 1, stored: false });
    expect(slow.got).toHaveLength(1);
  });
});

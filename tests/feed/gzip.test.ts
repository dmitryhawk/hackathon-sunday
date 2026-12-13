// The server compresses text responses when — and only when — the client says it accepts gzip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { startServer } from '../../server/index.ts';
import { createProxyFeed } from '../../src/feed/proxy.ts';

/** A raw HTTP GET: no automatic decompression, so the test sees exactly what is on the wire. */
function get(port: number, path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('history and liquidations: gzip with Accept-Encoding, identity without; the decoded bytes are identical', async () => {
  const server = await startServer({ port: 0, log: () => {} });
  try {
    for (const path of ['/api/history?symbol=BTC/USD&timeframe=5m&limit=2000&before=1797000000', '/api/liquidations?symbol=BTC/USD&from=1']) {
      const plain = await get(server.port, path);
      const packed = await get(server.port, path, { 'Accept-Encoding': 'gzip, deflate, br' });
      assert.equal(plain.status, 200);
      assert.equal(packed.status, 200);
      assert.equal(plain.headers['content-encoding'], undefined, 'no header → the response is not compressed');
      assert.equal(packed.headers['content-encoding'], 'gzip');
      for (const r of [plain, packed]) {
        assert.equal(r.headers.vary, 'Accept-Encoding', 'a cache must key on the request header');
        assert.equal(Number(r.headers['content-length']), r.body.length, 'Content-Length is the size on the wire');
        assert.match(String(r.headers['content-type']), /^application\/json/);
        assert.equal(r.headers['access-control-allow-origin'], '*');
      }
      assert.deepEqual(gunzipSync(packed.body), plain.body);
      if (path.includes('history')) {
        assert.equal(JSON.parse(plain.body.toString()).bars.length, 2000);
        assert.ok(packed.body.length < plain.body.length / 3, `2000 bars: ${plain.body.length} → ${packed.body.length} bytes`);
      }
    }
  } finally {
    await server.close();
  }
});

test('gzip: other encodings, q=0 style lists and tiny bodies are served as they are; errors stay readable', async () => {
  const server = await startServer({ port: 0, log: () => {} });
  try {
    const path = '/api/history?symbol=BTC/USD&timeframe=5m&limit=500';
    assert.equal((await get(server.port, path, { 'Accept-Encoding': 'br, deflate' })).headers['content-encoding'], undefined, 'gzip was not offered');
    assert.equal((await get(server.port, path, { 'Accept-Encoding': 'GZIP' })).headers['content-encoding'], 'gzip', 'case-insensitive');
    const health = await get(server.port, '/api/health', { 'Accept-Encoding': 'gzip' });
    assert.equal(health.headers['content-encoding'], undefined, 'not worth compressing 100 bytes');
    assert.equal(JSON.parse(health.body.toString()).mode, 'mock');
    const bad = await get(server.port, '/api/history?symbol=BTC/USD&timeframe=9m', { 'Accept-Encoding': 'gzip' });
    assert.equal(bad.status, 400);
    assert.match(JSON.parse(bad.body.toString()).error, /invalid timeframe/);
  } finally {
    await server.close();
  }
});

test('static files: text is compressed on request, HEAD carries the headers without a body, 404 is untouched', async () => {
  const server = await startServer({ port: 0, log: () => {} });
  try {
    const plain = await get(server.port, '/index.html');
    const packed = await get(server.port, '/index.html', { 'Accept-Encoding': 'gzip' });
    assert.equal(plain.status, 200);
    assert.equal(packed.headers['content-encoding'], 'gzip');
    assert.equal(packed.headers.vary, 'Accept-Encoding');
    assert.deepEqual(gunzipSync(packed.body), plain.body);
    assert.match(String(packed.headers['content-type']), /^text\/html/);
    const head = await get(server.port, '/index.html', { 'Accept-Encoding': 'gzip' }, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(head.headers['content-encoding'], 'gzip');
    assert.equal(Number(head.headers['content-length']), packed.body.length);
    const missing = await get(server.port, '/nope.js', { 'Accept-Encoding': 'gzip' });
    assert.equal(missing.status, 404);
  } finally {
    await server.close();
  }
});

test('a browser-style client (fetch, which asks for gzip itself) gets the same bars through ProxyFeed', async () => {
  const server = await startServer({ port: 0, log: () => {} });
  const feed = createProxyFeed({ baseUrl: `http://localhost:${server.port}` });
  try {
    const viaFetch = await feed.history({ symbol: 'BTC/USD', timeframe: '5m', limit: 2000, before: 1797000000 });
    const raw = JSON.parse((await get(server.port, '/api/history?symbol=BTC/USD&timeframe=5m&limit=2000&before=1797000000')).body.toString()).bars;
    assert.equal(viaFetch.length, 2000);
    assert.deepEqual(viaFetch, raw);
    const liq = await feed.liquidations('BTC/USD', 1);
    assert.ok(Array.isArray(liq.events));
  } finally {
    feed.destroy();
    await server.close();
  }
});

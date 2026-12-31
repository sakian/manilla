import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetchExport, quireSourceFromEnv, MAX_BYTES } from './pull.ts';

describe('fetching invoices from Quire (FR-39)', () => {
  test('needs both the address and the token', () => {
    assert.equal(quireSourceFromEnv({}), null);
    assert.equal(quireSourceFromEnv({ QUIRE_INVOICES_URL: 'https://quire.example.ts.net/api/export/invoices' }), null);
    assert.equal(quireSourceFromEnv({ QUIRE_INVOICES_URL: 'ftp://quire', QUIRE_EXPORT_TOKEN: 't' }), null);
    assert.equal(quireSourceFromEnv({ QUIRE_INVOICES_URL: 'not a url', QUIRE_EXPORT_TOKEN: 't' }), null);
    const source = quireSourceFromEnv({ QUIRE_INVOICES_URL: ' https://quire.example.ts.net/x ', QUIRE_EXPORT_TOKEN: ' t ' });
    assert.equal(source?.url.hostname, 'quire.example.ts.net');
    assert.equal(source?.token, 't');
  });

  let server: http.Server;
  let base: string;
  before(async () => {
    server = http.createServer((request, response) => {
      if (request.headers.authorization !== 'Bearer right') return response.writeHead(401).end();
      if (request.url === '/big') return response.end('x'.repeat(MAX_BYTES + 1));
      response.setHeader('content-type', 'application/json');
      response.end('{"format":"quire-invoices"}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  test('sends the token and returns the body', async () => {
    assert.deepEqual(await fetchExport({ url: new URL(`${base}/x`), token: 'right' }), { ok: true, body: '{"format":"quire-invoices"}' });
  });

  test('says what went wrong rather than throwing', async () => {
    const refused = await fetchExport({ url: new URL(`${base}/x`), token: 'wrong' });
    assert.equal(refused.ok, false);
    assert.match(!refused.ok ? refused.error : '', /QUIRE_EXPORT_TOKEN/);
    const big = await fetchExport({ url: new URL(`${base}/big`), token: 'right' });
    assert.equal(big.ok, false);
    const down = await fetchExport({ url: new URL('http://127.0.0.1:1/x'), token: 'right' });
    assert.match(!down.ok ? down.error : '', /Couldn’t reach Quire/);
  });
});

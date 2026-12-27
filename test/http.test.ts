/* Intent: the local address serves this computer only, and websites in a browser cannot use it. */
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { after, test } from 'node:test';
import { world } from './helpers.ts';

function post(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const sent = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (response) => {
      response.resume();
      resolve(response.statusCode!);
    });
    sent.on('error', reject);
    sent.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }));
  });
}

test('a foreign Host, a foreign Origin and a missing or wrong key are refused', async () => {
  const it = await world();
  after(() => it.close());
  const { port } = it.service;
  const key = `Bearer ${it.home.keys().install}`;
  const good = { host: `127.0.0.1:${port}`, authorization: key, accept: 'application/json, text/event-stream' };

  assert.equal(await post(port, '/mcp', good), 200);
  // A name pointed at this computer by a website.
  assert.equal(await post(port, '/mcp', { ...good, host: `evil.example:${port}` }), 403);
  assert.equal(await post(port, '/mcp', { ...good, origin: 'https://evil.example' }), 403);
  assert.equal(await post(port, '/mcp', { ...good, origin: 'null' }), 403);
  assert.equal(await post(port, '/mcp', { host: good.host }), 401);
  assert.equal(await post(port, '/api/ask', { ...good, authorization: 'Bearer wrong' }), 401);
  // The key tools hold does not open the owner's commands.
  assert.equal(await post(port, '/admin/status', good), 401);
});

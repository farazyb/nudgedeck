/* Intent: the local address serves this computer only, and websites in a browser cannot use it. */
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { after, test } from 'node:test';
import { world } from './helpers.ts';

const LIST = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

function post(port: number, path: string, headers: Record<string, string>, body = LIST): Promise<number> {
  return new Promise((resolve, reject) => {
    // Its own connection: the service closes one whose body it would not read.
    const sent = request({ host: '127.0.0.1', port, path, method: 'POST', agent: false, headers: { 'content-type': 'application/json', ...headers } }, (response) => {
      response.resume();
      resolve(response.statusCode!);
    });
    sent.on('error', reject);
    sent.end(body);
  });
}

test('a foreign Host, a foreign Origin and a missing or wrong key are refused', async () => {
  const it = await world();
  after(() => it.close());
  const { port } = it.service;
  const key = `Bearer ${it.home.toolKey('claude-code')}`;
  const good = { host: `127.0.0.1:${port}`, authorization: key, accept: 'application/json, text/event-stream' };

  assert.equal(await post(port, '/mcp', good), 200);
  // A name pointed at this computer by a website.
  assert.equal(await post(port, '/mcp', { ...good, host: `evil.example:${port}` }), 403);
  assert.equal(await post(port, '/mcp', { ...good, origin: 'https://evil.example' }), 403);
  assert.equal(await post(port, '/mcp', { ...good, origin: 'null' }), 403);
  assert.equal(await post(port, '/mcp', { host: good.host }), 401);
  assert.equal(await post(port, '/api/ask', { ...good, authorization: 'Bearer wrong' }), 401);
  // Another tool's name in front of this key's signature.
  assert.equal(await post(port, '/mcp', { ...good, authorization: key.replace('claude-code.', 'codex.') }), 401);
  // What the owner's own commands ask is answered on the private socket alone.
  assert.equal(await post(port, '/status', good), 404);
});

// Intent: the review's finding that one malformed or oversized request must not stop or swell the service.
test('a malformed target and an oversized body are refused, and the service goes on answering', async () => {
  const it = await world();
  after(() => it.close());
  const { port } = it.service;
  const good = { host: `127.0.0.1:${port}`, authorization: `Bearer ${it.home.toolKey('claude-code')}`, accept: 'application/json, text/event-stream' };

  assert.equal(await post(port, '//[', good), 404);
  const large = 'x'.repeat(5 * 1024 * 1024);
  assert.equal(await post(port, '/mcp', good, large), 413);
  // A request that would be accepted but for its size.
  assert.equal(await post(port, '/api/tell', good, JSON.stringify({ input: { message: 'Hello', project: 'recipe-box' }, padding: large })), 400);
  assert.equal(await post(port, '/mcp', good), 200);
});

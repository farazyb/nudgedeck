/* Intent: the local address serves this computer only, and websites in a browser cannot use it. */
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { after, test } from 'node:test';
import { world } from './helpers.ts';

const LIST = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

function post(port: number, path: string, headers: Record<string, string>, body = LIST): Promise<number> {
  return new Promise((resolve, reject) => {
    // Its own connection, so none of these exchanges waits behind another's upload.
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

// Answering while a body is still coming closes the connection on it, and macOS then drops the unread answer.
test('a request too large is refused only once the whole of it has arrived', { timeout: 30_000 }, async () => {
  const it = await world();
  after(() => it.close());
  const { port } = it.service;
  const good = { host: `127.0.0.1:${port}`, authorization: `Bearer ${it.home.toolKey('claude-code')}`, accept: 'application/json, text/event-stream' };
  // All but the last megabyte is more than the two ends can hold unread, so writing it takes the service past its limit.
  const body = Buffer.alloc(32 * 1024 * 1024, 'x');
  const held = body.length - 1024 * 1024;

  // Without a length the request is sent in chunks, and only reading it shows that it is too large.
  for (const [path, status, sized] of [['/mcp', 413, true], ['/mcp', 413, false], ['/api/tell', 400, true], ['/api/tell', 400, false]] as const) {
    let answered: number | undefined;
    const headers = { 'content-type': 'application/json', ...(sized ? { 'content-length': body.length } : {}), ...good };
    const sent = request({ host: '127.0.0.1', port, path, method: 'POST', agent: false, headers });
    after(() => sent.destroy());
    const answer = new Promise<number>((resolve, reject) => {
      sent.on('error', reject);
      sent.on('response', (response) => {
        response.resume();
        answered = response.statusCode!;
        resolve(answered);
      });
    });
    await new Promise((written) => sent.write(body.subarray(0, held), written));
    // A whole exchange on another connection: an answer already given to the first would have arrived by now.
    assert.equal(await post(port, '/mcp', good), 200);
    assert.equal(answered, undefined, `${path} answered before the body had arrived`);
    sent.end(body.subarray(held));
    assert.equal(await answer, status);
  }
});

// A sender that stops halfway would otherwise hold its connection for as long as the service runs.
test('a request that stops arriving is cut off, and a wait for an answer is not', { timeout: 10_000 }, async () => {
  const it = await world({ uploadMs: 500 });
  after(() => it.close());
  const { port } = it.service;
  const good = { host: `127.0.0.1:${port}`, authorization: `Bearer ${it.home.toolKey('claude-code')}`, accept: 'application/json, text/event-stream' };

  // One too large, which the service is reading, and one refused for its key, which it never reads.
  for (const headers of [good, { ...good, authorization: 'Bearer wrong' }]) {
    const sent = request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': 5 * 1024 * 1024, ...headers } });
    after(() => sent.destroy());
    sent.on('error', () => {});
    sent.on('response', (response) => response.resume());
    const closed = new Promise((resolve) => sent.on('close', resolve));
    sent.write('x');
    await closed;
  }

  const agent = await it.client();
  const asked = await it.call(agent, 'ask', { title: 'Why?', project: 'recipe-box', wait_seconds: 2 });
  assert.equal(asked.status, 'waiting');
});

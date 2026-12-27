/* Intent: a question survives hours of waiting and is never asked twice, and a tool sees only its own. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Home } from '../src/core/config.ts';
import { world } from './helpers.ts';

const question = { title: 'Which colour?', project: 'recipe-box', options: ['Green', 'Blue'], wait_seconds: 0 };

test('an answer collected after a restart arrives, and the question was sent once', async () => {
  const it = await world();
  after(() => it.close());
  const first = await it.call(await it.client(), 'ask', question);
  await it.fake.until(() => it.fake.buttons().length, 'the card');

  await it.restart();
  const agent = await it.client();
  // The agent asks again after its own restart and is given the same question.
  assert.equal((await it.call(agent, 'ask', question)).question_id, first.question_id);

  it.fake.tap('B · Blue');
  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'), 'the review');
  it.fake.tap('Send');
  await it.fake.until(() => it.fake.texts().some((t) => t.startsWith('Sent at')), 'the sent note');
  await it.restart();

  const later = await it.call(await it.client(), 'collect', { question_id: first.question_id });
  assert.deepEqual(later.answers.answer.picked, ['Blue']);
  assert.equal(it.fake.sent('sendRichMessage').length, 1);
});

test('a wait ends as soon as the answer is sent', async () => {
  const it = await world();
  after(() => it.close());
  const waiting = it.call(await it.client(), 'ask', { ...question, wait_seconds: 30 });
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  it.fake.tap('A · Green');
  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'), 'the review');
  const sent = Date.now();
  it.fake.tap('Send');
  assert.equal((await waiting).status, 'answered');
  assert.ok(Date.now() - sent < 5000);
});

test('another tool cannot read the question, even one that calls itself by the first one’s name', async () => {
  const it = await world();
  after(() => it.close());
  const mine = await it.client('claude-code');
  const asked = await it.call(mine, 'ask', question);
  const other = await it.client('codex', 'claude-code');
  await assert.rejects(it.call(other, 'collect', { question_id: asked.question_id }), /There is no question/);
  await assert.rejects(it.call(other, 'tell', { message: 'Hello', project: 'recipe-box', question_id: asked.question_id }), /There is no question/);
  // The same words from the other tool are its own question, not a way to the first one.
  assert.notEqual((await it.call(other, 'ask', question)).question_id, asked.question_id);
  // A bridge's card is not a tool's, even when it shows the tool's name.
  const bridged = it.service.core.host('test-bridge').ask({ origin: { tool: 'claude-code' }, title: 'Merge it?', actions: [{ id: 'merge', label: 'Merge' }] });
  await assert.rejects(it.call(mine, 'collect', { question_id: bridged.id }), /There is no question/);
});

/* Intent, from the review: asking again never sends again, also long after the answer was collected. */
test('the same question asked an hour after its answer was collected is not sent again', async () => {
  let ahead = 0;
  const it = await world({ now: () => Date.now() + ahead });
  after(() => it.close());
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', question);
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  it.fake.tap('A · Green');
  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'), 'the review');
  it.fake.tap('Send');
  await it.fake.until(() => it.fake.texts().some((t) => t.startsWith('Sent at')), 'the sent note');
  assert.equal((await it.call(agent, 'collect', { question_id: asked.question_id })).status, 'answered');

  ahead = 60 * 60_000;
  const again = await it.call(agent, 'ask', question);
  assert.equal(again.question_id, asked.question_id);
  assert.deepEqual(again.answers.answer.picked, ['Green']);
  assert.match(again.note, /^This was asked before and answered at .* To ask again, change the wording\.$/);
  assert.equal(it.fake.sent('sendRichMessage').length, 1);
});

/* Intent, from the review: a default is taken only where it can apply, and any allowed name keys an answer. */
test('a default that could never apply is refused, and a question may be named like an object’s own parts', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  const ask = (questions: object[]) => it.call(agent, 'ask', { title: 'Settings', project: 'recipe-box', questions, wait_seconds: 0 });
  await assert.rejects(ask([{ question: 'Size?', options: ['S', 'L'], default: 'S', required: true }]), /is required, so its default would never be used/);
  await assert.rejects(ask([{ question: 'Size?', options: ['S', 'L'], default: ['S', 'L'] }]), /takes one answer, so it takes one default/);

  const names = ['constructor', 'toString', '__proto__'];
  const asked = await ask(names.map((name) => ({ name, question: `About ${name}?`, options: ['Keep', 'Drop'] })));
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  const picks = () => it.fake.buttons().filter((b) => b.data.startsWith('p:'));
  for (const index of [0, 2, 4]) it.fake.press(picks()[index].data, picks()[index].messageId);
  await it.fake.until(() => picks().filter((b) => b.text.startsWith('✓')).length === 3, 'the picks');
  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'), 'the review');
  it.fake.tap('Send');
  await it.fake.until(() => it.fake.texts().some((t) => t.startsWith('Sent at')), 'the sent note');
  const { answers } = await it.call(agent, 'collect', { question_id: asked.question_id });
  assert.deepEqual(Object.entries(answers).map(([name, a]: [string, any]) => [name, a.picked]), [
    ['constructor', ['Keep']],
    ['toString', ['Keep']],
    ['__proto__', ['Keep']],
  ]);
});

test('the stdio command passes a tool’s call to the running service under the tool’s name', async () => {
  const it = await world();
  after(() => it.close());
  it.home.saveConfig({ port: it.service.port });
  const client = new Client({ name: 'something-else', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: ['--experimental-strip-types', 'src/cli/main.ts', 'mcp', 'cursor'], env: { ...(process.env as Record<string, string>), NUDGEDECK_HOME: it.home.dir } }),
  );
  after(() => client.close());
  await it.call(client, 'tell', { message: 'The build finished.', project: 'recipe-box' });
  await it.fake.until(() => it.fake.texts().length, 'the message');
  assert.equal(it.fake.texts()[0], 'recipe-box · cursor\nThe build finished.');
});

/* Intent, from the review: a key or a question is never handed to whatever holds the port while the service is down. */
test('with the service stopped, whoever holds its port is told nothing', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nudgedeck-impostor-'));
  let connections = 0;
  const impostor = createServer((_request, response) => response.end('{"version":"0.1.0"}'));
  impostor.on('connection', () => connections++);
  await new Promise<void>((resolve) => impostor.listen(0, '127.0.0.1', resolve));
  new Home(dir).saveConfig({ port: (impostor.address() as AddressInfo).port });
  const env = { ...(process.env as Record<string, string>), NUDGEDECK_HOME: dir };
  const client = new Client({ name: 'cursor', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--experimental-strip-types', 'src/cli/main.ts', 'mcp', 'cursor'], env }));
  t.after(async () => {
    await client.close();
    impostor.closeAllConnections();
    impostor.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const result = await client.callTool({ name: 'tell', arguments: { message: 'The build finished.', project: 'recipe-box' } });
  const status = spawn(process.execPath, ['--experimental-strip-types', 'src/cli/main.ts', 'status'], { env });
  let screen = '';
  status.stdout.on('data', (chunk) => (screen += chunk));
  await new Promise((resolve) => status.on('close', resolve));

  assert.match((result.content as { text: string }[])[0].text, /service is not running/);
  assert.match(screen, /Service: not running/);
  assert.equal(connections, 0);
});

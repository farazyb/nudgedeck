/* Intent: a question survives hours of waiting and is never asked twice, and a tool sees only its own. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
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

test('another tool cannot read the question', async () => {
  const it = await world();
  after(() => it.close());
  const asked = await it.call(await it.client('claude-code'), 'ask', question);
  const other = await it.client('codex-mcp-client');
  await assert.rejects(it.call(other, 'collect', { question_id: asked.question_id }), /There is no question/);
});

test('the stdio command passes a tool’s call to the running service under the tool’s name', async () => {
  const it = await world();
  after(() => it.close());
  it.home.saveConfig({ port: it.service.port });
  const client = new Client({ name: 'cursor', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: ['--experimental-strip-types', 'src/cli/main.ts', 'mcp'], env: { ...(process.env as Record<string, string>), NUDGEDECK_HOME: it.home.dir } }),
  );
  after(() => client.close());
  await it.call(client, 'tell', { message: 'The build finished.', project: 'recipe-box' });
  await it.fake.until(() => it.fake.texts().length, 'the message');
  assert.equal(it.fake.texts()[0], 'recipe-box · cursor\nThe build finished.');
});

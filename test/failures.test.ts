/* Intent, from the review: what could not be delivered or received is said, and nothing already held is lost to it. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { OWNER } from './fake-telegram.ts';
import { world } from './helpers.ts';

test('a question Telegram refuses in every form is closed, and its asker and the owner are told why', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  for (const method of ['sendRichMessage', 'sendPhoto', 'sendMessage']) it.fake.fail(method, 400, 'Bad Request: not today');
  const out = await it.call(agent, 'ask', { title: 'Ship it?', project: 'recipe-box', actions: [{ label: 'Go' }], wait_seconds: 20 });
  assert.equal(out.status, 'closed');
  assert.match(out.note, /Telegram refused this question, so it did not reach the phone: .*not today/);
  await it.fake.until(() => it.fake.texts().some((t) => t.startsWith(`Question ${out.question_id} from recipe-box · claude-code could not be shown`)), 'the notice');
});

test('tell says when Telegram refused the message, and the owner hears that something was lost', async () => {
  const it = await world();
  after(() => it.close());
  it.fake.fail('sendMessage', 400, 'Bad Request: not today');
  const out = await it.call(await it.client(), 'tell', { message: 'The build finished.', project: 'recipe-box' });
  assert.equal(out.delivery, 'failed');
  assert.match(out.note, /not today/);
  await it.fake.until(() => it.fake.texts().some((t) => t.startsWith('Something from recipe-box · claude-code could not be sent here.')), 'the notice');
});

test('a file that cannot be downloaded leaves the earlier answer standing', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', { title: 'Why?', project: 'recipe-box', wait_seconds: 0 });
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  const prompts = () => [...it.fake.chat.values()].filter((m) => m.params.reply_markup?.force_reply);
  it.fake.tap('✎ Write your answer');
  await it.fake.until(() => prompts().length === 1, 'the prompt');
  it.fake.send(OWNER, { text: 'First words' }, prompts()[0].id);
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === '✓ ✎ First words'), 'the written answer');

  // Telegram does not know this file, so it cannot be fetched.
  it.fake.send(OWNER, { document: { file_id: 'gone', file_name: 'photo.png', file_size: 3 }, caption: 'Look' }, prompts()[0].id);
  await it.fake.until(() => it.fake.texts().some((t) => t.startsWith('photo.png could not be received')), 'the notice');
  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'), 'the review');
  it.fake.tap('Send');
  const out = await it.call(agent, 'collect', { question_id: asked.question_id, wait_seconds: 20 });
  assert.equal(out.answers.answer.written, 'First words');
});

test('a review longer than one message keeps every answer, with Send under the last page', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  const questions = Array.from({ length: 10 }, (_, i) => ({ question: `Question ${i + 1} ${'about the importer '.repeat(30)}end${i + 1}`, options: ['Yes'], default: 'Yes' }));
  await it.call(agent, 'ask', { title: 'Many things', project: 'recipe-box', questions, wait_seconds: 0 });
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'), 'the review');
  const pages = [...it.fake.chat.values()].filter((m) => m.method === 'sendMessage');
  assert.ok(pages.length > 1, `${pages.length} page`);
  for (const [i, page] of pages.entries()) {
    assert.ok(page.params.text.length <= 4096);
    assert.ok(i === 0 || page.params.text.startsWith('recipe-box · claude-code (continued)\n'), `page ${i + 1} names no source`);
  }
  const all = pages.map((p) => p.params.text).join('\n');
  for (let i = 1; i <= 10; i++) assert.ok(all.includes(`end${i}`), `question ${i} is missing`);
  assert.deepEqual(it.fake.buttons().filter((b) => b.data.startsWith('y:')).map((b) => b.messageId), [pages.at(-1)!.id]);

  it.fake.tap('Send');
  await it.fake.until(() => it.fake.texts().some((t) => t.startsWith('Sent at')), 'the receipt');
  await it.fake.until(() => !it.fake.buttons().some((b) => b.data.startsWith('y:')), 'Send to go');
});

test('a long message names its source on every part, and a reply to any part reaches its question', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', { title: 'Ready?', project: 'recipe-box', actions: [{ label: 'Go' }], wait_seconds: 0 });
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  const card = it.fake.button('Go').messageId;
  const out = await it.call(agent, 'tell', { message: 'line of the log\n'.repeat(600), project: 'recipe-box', question_id: asked.question_id });
  assert.equal(out.delivery, 'delivered');
  const parts = it.fake.sent('sendMessage');
  assert.equal(parts.length, 3);
  for (const part of parts) assert.ok(part.params.text.startsWith('recipe-box · claude-code\n'));
  assert.equal(parts[0].params.reply_parameters.message_id, card);

  const second = [...it.fake.chat.values()].filter((m) => m.method === 'sendMessage')[1].id;
  it.fake.send(OWNER, { text: 'What broke?' }, second);
  const heard = await it.call(agent, 'collect', { question_id: asked.question_id, wait_seconds: 20 });
  assert.deepEqual(heard.replies.map((r: { text: string }) => r.text), ['What broke?']);
});

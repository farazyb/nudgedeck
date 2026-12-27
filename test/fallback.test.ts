/* Intent: a question is never lost. When a richer form fails, a plainer one with the same buttons goes out. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { plainRenderer, world, type World } from './helpers.ts';

const spec = { origin: { tool: 'claude-code' }, title: 'Keep the cache?', questions: [{ name: 'q', label: 'Cache', kind: 'one' as const, options: [{ value: 'keep', label: 'Keep' }] }] };

async function answer(it: World): Promise<void> {
  // Buttons under one message name their question.
  it.fake.tap('1A · Keep');
  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'), 'the review');
  it.fake.tap('Send');
  await it.fake.until(() => it.fake.texts().some((t) => t.startsWith('Sent at')), 'the sent note');
}

test('a card that cannot be drawn goes as text with its buttons', async () => {
  const it = await world({
    renderer: {
      ...plainRenderer,
      draw: async () => {
        throw new Error('the browser stopped');
      },
    },
  });
  after(() => it.close());
  const card = it.service.core.host('test').ask(spec);
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  assert.match(it.fake.texts()[0], /Keep the cache\?\n\n1\. Cache\nA · Keep/);
  await answer(it);
  assert.equal(it.service.core.host('test').card(card.id)!.status, 'answered');
});

test('a rich message Telegram refuses goes as ordinary pictures with its buttons', async () => {
  const it = await world();
  after(() => it.close());
  it.fake.fail('sendRichMessage', 400, 'Bad Request: RICH_MESSAGE_INVALID');
  const card = it.service.core.host('test').ask(spec);
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  assert.equal(it.fake.sent('sendPhoto').length, 1);
  await answer(it);
  assert.equal(it.service.core.host('test').card(card.id)!.status, 'answered');
});

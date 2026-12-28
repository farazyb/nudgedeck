/* Intent: a question is never lost. When a richer form fails, a plainer one with the same buttons goes out. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { OWNER } from './fake-telegram.ts';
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

test('parts of a refused form are gone before the plainer form is shown, through a failed removal and a restart', async () => {
  const it = await world({
    renderer: {
      ...plainRenderer,
      async draw(card, folder, theme) {
        const [picture, question, ...rest] = await plainRenderer.draw(card, folder, theme);
        return [picture, question, picture, ...rest];
      },
    },
  });
  after(() => it.close());
  it.fake.fail('sendRichMessage', 400, 'Bad Request: RICH_MESSAGE_INVALID');
  // The first picture arrives and the second is refused.
  it.fake.fail('sendPhoto', 400, 'Bad Request: PHOTO_INVALID_DIMENSIONS', 1);
  it.fake.fail('deleteMessage', 500, 'Internal Server Error');
  it.service.core.host('test').ask(spec);
  await it.fake.until(() => it.fake.sent('deleteMessage').length === 1, 'the failed removal');
  await it.restart();
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Review and send'), 'the text form');

  assert.deepEqual([...it.fake.chat.values()].map((m) => m.method), ['sendMessage']);
  assert.equal(it.fake.sent('sendPhoto').length, 2);
});

test('a part Telegram will not delete loses its buttons and a reply to it still reaches the question', async () => {
  const it = await world({
    renderer: {
      ...plainRenderer,
      async draw(card, folder, theme) {
        const [picture, question, ...rest] = await plainRenderer.draw(card, folder, theme);
        return [picture, question, picture, ...rest];
      },
    },
  });
  after(() => it.close());
  it.fake.fail('sendRichMessage', 400, 'Bad Request: RICH_MESSAGE_INVALID');
  it.fake.fail('sendPhoto', 400, 'Bad Request: PHOTO_INVALID_DIMENSIONS', 1);
  it.fake.fail('deleteMessage', 400, 'Bad Request: message can\'t be deleted for everyone');
  const host = it.service.core.host('test');
  const card = host.ask(spec);
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Review and send'), 'the text form');
  const [kept] = [...it.fake.chat.values()];
  assert.equal(kept.method, 'sendPhoto');
  assert.equal(it.fake.buttons().some((b) => b.messageId === kept.id), false);

  it.fake.send(OWNER, { text: 'About the old picture' }, kept.id);
  await it.fake.until(() => host.card(card.id)!.replies.length, 'the reply');
});

// Intent: the approved plan keeps one working set of controls; a part that was taken back is not one.
test('buttons still showing on a part that was taken back change nothing', async () => {
  const it = await world({
    renderer: {
      ...plainRenderer,
      async draw(card, folder, theme) {
        const [picture, question, ...rest] = await plainRenderer.draw(card, folder, theme);
        return [picture, question, picture, ...rest];
      },
    },
  });
  after(() => it.close());
  it.fake.fail('sendRichMessage', 400, 'Bad Request: RICH_MESSAGE_INVALID');
  it.fake.fail('sendPhoto', 400, 'Bad Request: PHOTO_INVALID_DIMENSIONS', 1);
  // Telegram neither deletes the part nor lets its buttons be removed.
  it.fake.fail('deleteMessage', 400, "Bad Request: message can't be deleted for everyone");
  it.fake.fail('editMessageReplyMarkup', 400, "Bad Request: message can't be edited");
  const host = it.service.core.host('test');
  const card = host.ask(spec);
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Review and send'), 'the text form');
  const [kept] = [...it.fake.chat.values()];
  const old = it.fake.buttons().find((b) => b.messageId === kept.id)!;

  it.fake.press(old.data, old.messageId);
  await it.fake.until(() => it.fake.sent('answerCallbackQuery').length, 'the notice');

  assert.match(it.fake.sent('answerCallbackQuery')[0].params.text, /out of date/);
  assert.equal(it.fake.buttons().some((b) => b.text.startsWith('✓')), false);
});

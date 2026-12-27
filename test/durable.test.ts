/* Intent: a restart loses nothing and sends nothing twice. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { world } from './helpers.ts';

const spec = { origin: { tool: 'claude-code' }, title: 'Pick one', questions: [{ name: 'q', label: 'One', kind: 'one' as const, options: [{ value: 'a', label: 'Alpha' }] }] };

test('a question Telegram could not take yet is sent once after a restart', async () => {
  const it = await world();
  after(() => it.close());
  it.fake.fail('sendRichMessage', 500, 'Internal Server Error');
  it.service.core.host('test').ask(spec);
  await it.fake.until(() => it.fake.sent('sendRichMessage').length === 1, 'the first try');
  await it.restart();
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  const note = (text: string) => it.service.core.host('test').tell({ tool: 'claude-code' }, text);
  note('before');
  await it.fake.until(() => it.fake.texts().length === 1, 'the first note');
  await it.restart();
  note('after');
  await it.fake.until(() => it.fake.texts().some((t) => t.endsWith('after')), 'the later note');
  // The refused attempt and the one that arrived.
  assert.equal(it.fake.sent('sendRichMessage').length, 2);
  assert.deepEqual(it.fake.sent('sendMessage').map((c) => c.params.text), ['claude-code\nbefore', 'claude-code\nafter']);
});

test('a press handled before a restart is not handled again after it', async () => {
  const it = await world();
  after(() => it.close());
  const host = it.service.core.host('test');
  const card = host.ask(spec);
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  it.fake.tap('A · Alpha');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === '✓ A · Alpha'), 'the pick to show');

  await it.restart();
  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'), 'the review');
  // Handled twice, the pick would have been taken off again.
  assert.match(it.fake.texts().at(-1)!, /→ Alpha/);
  it.fake.tap('Send');
  await it.fake.until(() => it.fake.texts().some((t) => t.startsWith('Sent at')), 'the sent note');
  assert.deepEqual(it.service.core.host('test').card(card.id)!.answer!.fields.q.values, ['a']);
});

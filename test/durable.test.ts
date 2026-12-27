/* Intent: a restart loses nothing and sends nothing twice. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { OWNER } from './fake-telegram.ts';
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

/* Intent, from the review: a process that dies while finishing a job does not do its work twice. */
test('a reply interrupted between keeping it and crossing its job off is kept once', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', { title: 'Which photo?', project: 'recipe-box', wait_seconds: 0 });
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  const { store } = it.service.core.ctx;
  // Whatever finishing the download wrote before its job could be removed survives; the rest does not.
  store.run("CREATE TRIGGER stopped BEFORE DELETE ON jobs WHEN OLD.kind='download' BEGIN SELECT RAISE(ABORT, 'stopped here'); END");
  const file = { file_id: it.fake.stored(Buffer.from('abc')), file_name: 'a.bin', file_size: 3 };
  it.fake.send(OWNER, { document: file }, it.fake.button('Review and send').messageId);
  await it.fake.until(() => store.get("SELECT 1 FROM jobs WHERE kind='download' AND status='failed'"), 'the interruption');
  store.run('DROP TRIGGER stopped');
  // As a killed process leaves it.
  store.run("UPDATE jobs SET status='sending' WHERE kind='download'");
  await it.restart();

  // Everything queued has been sent, so a second note would be on the screen by now.
  await it.fake.until(() => !it.service.core.ctx.store.get('SELECT 1 FROM jobs') && it.fake.texts().some((t) => t.startsWith('Kept for')), 'the queue to empty');
  const heard = await it.call(await it.client(), 'collect', { question_id: asked.question_id, wait_seconds: 0 });
  assert.equal(heard.replies.length, 1);
  assert.equal(it.fake.texts().filter((t) => t.startsWith('Kept for')).length, 1);
});

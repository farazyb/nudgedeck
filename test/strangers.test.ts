/* Intent: the bot answers its owner alone. Messages, button presses and files from anyone else get nothing. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { OWNER, STRANGER } from './fake-telegram.ts';
import { world } from './helpers.ts';

test('a stranger’s message, button press and file get nothing', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', { title: 'Delete the branch?', project: 'recipe-box', actions: [{ label: 'Delete it' }], wait_seconds: 0 });
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  const before = it.fake.calls.length;
  const button = it.fake.button('Delete it');

  it.fake.send(STRANGER, { text: 'hello' });
  it.fake.send(STRANGER, { text: '/start' });
  it.fake.send(STRANGER, { document: { file_id: it.fake.stored(Buffer.from('x')), file_name: 'x.apk', file_size: 1 } });
  it.fake.press(button.data, button.messageId, STRANGER);
  // The owner's own account in a group is not the owner's chat either.
  it.fake.push({ message: { message_id: 900, date: 1, from: OWNER, chat: { id: -100200300, type: 'group' }, text: '/help' } });
  // Updates are handled in order: once this one is answered, the ones above have been too.
  it.fake.send(OWNER, { text: '/help' });
  await it.fake.until(() => it.fake.calls.length > before, 'the answer to the owner');

  assert.deepEqual(it.fake.calls.slice(before).map((c) => [c.method, c.params.chat_id]), [['sendMessage', OWNER.id]]);
  assert.equal(it.service.core.ctx.store.get<{ status: string }>('SELECT status FROM cards WHERE id=?', asked.question_id)!.status, 'open');
});

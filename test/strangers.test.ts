/* Intent: the bot answers its owner alone. Messages, button presses and files from anyone else get nothing. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { OWNER, STRANGER } from './fake-telegram.ts';
import { world } from './helpers.ts';

test('a stranger’s messages, button press and files get nothing', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', { title: 'Delete the branch?', project: 'recipe-box', actions: [{ label: 'Delete it' }], wait_seconds: 0 });
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  const before = it.fake.calls.length;
  const button = it.fake.button('Delete it');
  const card = button.messageId;
  const file = (name: string) => ({ file_id: it.fake.stored(Buffer.from(name)), file_name: name, file_size: name.length });

  it.fake.send(STRANGER, { text: 'zebra hello' });
  it.fake.send(STRANGER, { text: '/start' });
  it.fake.send(STRANGER, { document: file('zebra.apk'), caption: 'zebra caption' }, card);
  it.fake.send(STRANGER, { document: file('zebra-1.txt'), media_group_id: 'z', caption: 'zebra album' });
  it.fake.send(STRANGER, { document: file('zebra-2.txt'), media_group_id: 'z' });
  it.fake.press(button.data, button.messageId, STRANGER);
  // The owner's own account in a group is not the owner's chat either.
  it.fake.push({ message: { message_id: 900, date: 1, from: OWNER, chat: { id: -100200300, type: 'group' }, text: '/help zebra' } });
  // The sentinels: one owner message for the chat and one owner file for the downloads.
  const mine = file('mine.txt');
  it.fake.send(OWNER, { document: mine }, card);
  it.fake.send(OWNER, { text: '/help' });
  const answered = () => it.fake.calls.slice(before).filter((c) => c.method === 'sendMessage');
  await it.fake.until(() => answered().some((c) => c.params.text.startsWith('Kept for')) && answered().some((c) => c.params.text.startsWith('NudgeDeck brings')), 'both answers to the owner');

  assert.deepEqual(
    it.fake.calls
      .slice(before)
      .map((c) => [c.method, c.params.chat_id ?? c.params.file_id])
      .sort(),
    [
      ['getFile', mine.file_id],
      ['sendMessage', OWNER.id],
      ['sendMessage', OWNER.id],
    ],
  );
  const { store } = it.service.core.ctx;
  for (const table of ['jobs', 'albums', 'replies', 'events', 'messages']) {
    assert.doesNotMatch(JSON.stringify(store.all(`SELECT * FROM ${table}`)), /zebra/, table);
  }
  assert.equal(store.get<{ status: string }>('SELECT status FROM cards WHERE id=?', asked.question_id)!.status, 'open');
});

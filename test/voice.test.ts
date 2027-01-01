/* Intent: the approved NudgeDeck voice plan routes dictation as text, never as a button or command. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { OwnerEvent } from '../src/core/extension.ts';
import { OWNER } from './fake-telegram.ts';
import { world, type World } from './helpers.ts';

// Public-domain human speech: https://commons.wikimedia.org/wiki/File:Salam-s1.ogg
const clip = readFileSync(new URL('./fixtures/salam-s1.ogg', import.meta.url));
function recording(it: World) {
  return { voice: { file_id: it.fake.stored(clip), file_size: clip.length, mime_type: 'audio/ogg', duration: 1 } };
}

const heard = 'سلام';

test('dictation is shown beneath the recording and goes to the MCP reply or free-text draft, without submitting', async (t) => {
  const it = await world({ transcribe: async () => heard });
  t.after(() => it.close());
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', { title: 'What did you hear?', project: 'recipe-box', wait_seconds: 0 });
  await it.fake.until(() => it.fake.buttons().length > 0);
  const card = it.fake.button('Review and send').messageId;
  const replyId = it.fake.send(OWNER, recording(it), card);
  await it.fake.until(() => it.fake.texts().some((text) => text.startsWith('Kept for')));
  const reply = await it.call(agent, 'collect', { question_id: asked.question_id, wait_seconds: 0 });
  assert.equal(reply.replies[0].text, heard);
  assert.deepEqual(reply.replies[0].files, []);
  const echo = it.fake.sent('sendMessage').find((m) => m.params.text === `What I understood\n${heard}`);
  assert.equal(echo?.params.reply_parameters.message_id, replyId);

  it.fake.tap(/Write/);
  await it.fake.until(() => it.fake.sent('sendMessage').some((m) => m.params.reply_markup?.force_reply));
  const prompt = [...it.fake.chat.values()].find((m) => m.params.reply_markup?.force_reply)!;
  it.fake.send(OWNER, recording(it), prompt.id);
  await it.fake.until(() => it.fake.sent('sendMessage').filter((m) => m.params.text === `What I understood\n${heard}`).length === 2);
  const waiting = await it.call(agent, 'collect', { question_id: asked.question_id, wait_seconds: 0 });
  assert.equal(waiting.status, 'waiting');
  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'));
  it.fake.tap('Send');
  const answered = await it.call(agent, 'collect', { question_id: asked.question_id, wait_seconds: 10 });
  assert.equal(answered.answers.answer.written, heard);
});

test('command-shaped transcription goes to the plain-message listener, not Telegram command handling', async (t) => {
  const events: OwnerEvent[] = [];
  const it = await world({
    transcribe: async () => '/away',
    extensions: [{ name: 'bridge', async start(host) {
      host.command('away', 'Change routing for approvals', async () => 'Away mode is on.');
      host.listen(async (event) => { events.push(event); }, { messages: true });
    } }],
  });
  t.after(() => it.close());
  it.fake.send(OWNER, recording(it));
  // The typed command proves this listener really registered a command with the same spelling.
  await it.fake.until(() => events.length > 0);
  assert.deepEqual(events, [{ kind: 'message', text: '/away', files: [] }]);
  assert.ok(!it.fake.texts().includes('Away mode is on.'));
  it.fake.send(OWNER, { text: '/away' });
  await it.fake.until(() => it.fake.texts().includes('Away mode is on.'));
});

test('a failed decoder tells the owner and leaves the original recording available', async (t) => {
  const it = await world({ transcribe: async () => { throw new Error('decoder failed'); } });
  t.after(() => it.close());
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', { title: 'What did you hear?', project: 'recipe-box', wait_seconds: 0 });
  await it.fake.until(() => it.fake.buttons().length > 0);
  const replyId = it.fake.send(OWNER, recording(it), it.fake.button('Review and send').messageId);
  await it.fake.until(() => it.fake.texts().some((text) => text.startsWith('Kept for')));
  const message = it.fake.sent('sendMessage').find((m) => m.params.text === 'Voice transcription failed. The recording was kept.');
  assert.equal(message?.params.reply_parameters.message_id, replyId);
  const answer = await it.call(agent, 'collect', { question_id: asked.question_id, wait_seconds: 0 });
  assert.equal(answer.replies[0].text, '');
  assert.deepEqual(readFileSync(answer.replies[0].files[0].path), clip);
});

test('an empty transcript is reported beneath the recording even without a tool taking messages', async (t) => {
  const it = await world({ transcribe: async () => '' });
  t.after(() => it.close());
  const id = it.fake.send(OWNER, recording(it));
  await it.fake.until(() => it.fake.texts().some((text) => text.includes('No connected tool takes new messages')));
  const message = it.fake.sent('sendMessage').find((m) => m.params.text === 'No speech was understood. The recording was kept.');
  assert.equal(message?.params.reply_parameters.message_id, id);
});

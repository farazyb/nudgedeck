/*
 * The speech engine is stood in for by a script in its place that prints a reading recorded from the
 * real one, so everything NudgeDeck does with a reading is the shipped code. Both recordings the
 * readings come from are in FLEURS (CC BY 4.0, https://huggingface.co/datasets/google/fleurs).
 */
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { OwnerEvent } from '../src/core/extension.ts';
import type { Reading } from '../src/voice/local.ts';
import { OWNER } from './fake-telegram.ts';
import { world, type World } from './helpers.ts';

const readings = JSON.parse(readFileSync(new URL('./fixtures/voice-readings.json', import.meta.url), 'utf8')) as
  Record<'english' | 'persian' | 'mixed' | 'silence', Reading>;
/** The English sentence of the first reading, as a Telegram voice message. */
const clip = readFileSync(new URL('./fixtures/voice-english.ogg', import.meta.url));

function recording(it: World) {
  return { voice: { file_id: it.fake.stored(clip), file_size: clip.length, mime_type: 'audio/ogg', duration: 5 } };
}

/** Turns speech on, with an engine that prints `reading`, or that fails when there is none. */
function engine(it: World, reading?: Reading): void {
  it.home.saveConfig({ voice: 'local' });
  const bin = join(it.home.dir, 'voice', 'env', 'bin');
  mkdirSync(bin, { recursive: true });
  if (reading) writeFileSync(join(bin, 'reading.json'), JSON.stringify(reading));
  writeFileSync(join(bin, 'python'), reading ? '#!/bin/sh\ncat "$(dirname "$0")/reading.json"\n' : '#!/bin/sh\nexit 1\n');
  chmodSync(join(bin, 'python'), 0o700);
}

const kept = (it: World): Buffer[] =>
  readdirSync(it.home.received, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name)));

/** A listener for plain messages, as a bridge registers one. */
async function listening(t: TestContext): Promise<{ it: World; events: OwnerEvent[] }> {
  const events: OwnerEvent[] = [];
  const it = await world({
    extensions: [{ name: 'bridge', async start(host) {
      host.command('away', 'Change routing for approvals', async () => 'Away mode is on.');
      host.listen(async (event) => { events.push(event); }, { messages: true });
    } }],
  });
  t.after(() => it.close());
  return { it, events };
}

const echoes = (it: World) => it.fake.sent('sendMessage').filter((m) => m.params.text.startsWith('What I understood\n'));

// Intent: the approved voice plan. Dictation goes where typed words would, shows under the recording and sends nothing by itself.
test('dictation is shown beneath the recording and goes to the MCP reply or free-text draft, without submitting', async (t) => {
  const it = await world();
  t.after(() => it.close());
  engine(it, readings.english);
  const heard = readings.english.text;
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', { title: 'What did you hear?', project: 'recipe-box', wait_seconds: 0 });
  await it.fake.until(() => it.fake.buttons().length > 0);
  const replyId = it.fake.send(OWNER, recording(it), it.fake.button('Review and send').messageId);
  await it.fake.until(() => it.fake.texts().some((text) => text.startsWith('Kept for')));
  const reply = await it.call(agent, 'collect', { question_id: asked.question_id, wait_seconds: 0 });
  assert.equal(reply.replies[0].text, heard);
  assert.deepEqual(reply.replies[0].files, []);
  assert.equal(echoes(it)[0].params.text, `What I understood\n${heard}`);
  assert.equal(echoes(it)[0].params.reply_parameters.message_id, replyId);
  assert.deepEqual(kept(it), [clip]);

  it.fake.tap(/Write/);
  await it.fake.until(() => it.fake.sent('sendMessage').some((m) => m.params.reply_markup?.force_reply));
  const prompt = [...it.fake.chat.values()].find((m) => m.params.reply_markup?.force_reply)!;
  // Intent: the chat says plainly that speech is English only.
  assert.match(prompt.params.text, /A file or an English voice message works too\./);
  it.fake.send(OWNER, recording(it), prompt.id);
  await it.fake.until(() => echoes(it).length === 2);
  const waiting = await it.call(agent, 'collect', { question_id: asked.question_id, wait_seconds: 0 });
  assert.equal(waiting.status, 'waiting');
  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'));
  it.fake.tap('Send');
  const answered = await it.call(agent, 'collect', { question_id: asked.question_id, wait_seconds: 10 });
  assert.equal(answered.answers.answer.written, heard);
});

// Intent: the approved voice plan. Voice never picks.
test('a voice message written to a choice question changes no choice', async (t) => {
  const it = await world();
  t.after(() => it.close());
  engine(it, readings.english);
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', { title: 'Ship it?', project: 'recipe-box', options: ['Yes', 'No'], wait_seconds: 0 });
  await it.fake.until(() => it.fake.buttons().length > 0);
  it.fake.tap('✎ Something else');
  await it.fake.until(() => it.fake.sent('sendMessage').some((m) => m.params.reply_markup?.force_reply));
  const prompt = [...it.fake.chat.values()].find((m) => m.params.reply_markup?.force_reply)!;
  const draft = (): string => it.service.core.ctx.store.get<{ draft: string }>('SELECT draft FROM cards WHERE id=?', asked.question_id)!.draft;
  const before = draft();
  it.fake.send(OWNER, recording(it), prompt.id);
  await it.fake.until(() => it.fake.texts().includes('Voice does not change choices. Tap an option or type your write-in answer.'));
  assert.equal(draft(), before);
});

// Intent: the approved voice plan. Voice never runs a command.
test('command-shaped transcription goes to the plain-message listener, not Telegram command handling', async (t) => {
  const { it, events } = await listening(t);
  // Not a recorded reading: the engine has no reason to write a slash, and this must hold if it ever does.
  engine(it, { text: '/away', windows: [['en', 1]] });
  const id = it.fake.send(OWNER, recording(it));
  await it.fake.until(() => events.length > 0);
  assert.deepEqual(events, [{ kind: 'message', text: '/away', files: [], messageId: id }]);
  assert.ok(!it.fake.texts().includes('Away mode is on.'));
  // The typed command proves this listener really registered a command with the same spelling.
  it.fake.send(OWNER, { text: '/away' });
  await it.fake.until(() => it.fake.texts().includes('Away mode is on.'));
  // A command run by the recording would have answered ahead of the typed one.
  assert.equal(it.fake.texts().filter((text) => text === 'Away mode is on.').length, 1);
});

// Intent: the approved voice plan. A failed result is reported and the recording is kept.
test('a failed decoder tells the owner and passes the original recording on', async (t) => {
  const it = await world();
  t.after(() => it.close());
  engine(it);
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

// Intent: the approved voice plan. An empty result is reported, and the recording is kept even when no tool takes it.
test('a recording with no speech is reported and stays on the computer when no tool takes messages', async (t) => {
  const it = await world();
  t.after(() => it.close());
  engine(it, readings.silence);
  const id = it.fake.send(OWNER, recording(it));
  await it.fake.until(() => it.fake.texts().some((text) => text.includes('No connected tool takes new messages')));
  const message = it.fake.sent('sendMessage').find((m) => m.params.text === 'No speech was understood. The recording was kept.');
  assert.equal(message?.params.reply_parameters.message_id, id);
  assert.deepEqual(kept(it), [clip]);
});

// Intent: speech is English only, and other speech must not come back as invented English without a warning.
test('speech in another language is not passed on as English words', async (t) => {
  const { it, events } = await listening(t);
  engine(it, readings.persian);
  const id = it.fake.send(OWNER, recording(it));
  const said = () => it.fake.sent('sendMessage').find((m) => m.params.text.startsWith('This sounds like'));
  await it.fake.until(() => events.length > 0 && said());
  assert.equal(said()!.params.text, 'This sounds like Persian. Voice transcription is English only, so it was not turned into text. The recording was kept.');
  assert.equal(said()!.params.reply_parameters.message_id, id);
  assert.deepEqual(echoes(it), []);
  const [event] = events as Extract<OwnerEvent, { kind: 'message' }>[];
  assert.equal(event.text, '');
  assert.deepEqual(readFileSync(event.files[0].path), clip);
});

// Intent: speech is English only, and other speech must not come back as invented English without a warning.
test('a recording partly in another language is passed on whole, with a warning in the words', async (t) => {
  const { it, events } = await listening(t);
  engine(it, readings.mixed);
  it.fake.send(OWNER, recording(it));
  await it.fake.until(() => events.length > 0 && echoes(it).length > 0);
  const passed = `[Part of this recording sounds like Persian. Voice transcription is English only, so words from that part may be wrong.]\n${readings.mixed.text}`;
  assert.equal((events[0] as { text: string }).text, passed);
  assert.equal(echoes(it)[0].params.text, `What I understood\n${passed}`);
});

// Intent: the chat says plainly that speech is English only.
test('the help says voice is English only when transcription is on', async (t) => {
  const it = await world();
  t.after(() => it.close());
  engine(it, readings.english);
  it.fake.send(OWNER, { text: '/help' });
  await it.fake.until(() => it.fake.texts().some((text) => text.startsWith('NudgeDeck brings questions')));
  assert.match(it.fake.texts().at(-1)!, /A voice message in English is turned into text on your computer\. Other languages are not transcribed\./);
});

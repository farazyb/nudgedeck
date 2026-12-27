/*
 * Intent, from the review's findings on handing the bot over: whoever owns the bot now gets the open
 * questions, and nothing queued, pressed or typed for an earlier owner, bot or version acts after that.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { startIfAlone, startService } from '../src/cli/service.ts';
import { disconnect, replaceToken } from '../src/core/account.ts';
import { AlreadyRunning } from '../src/core/config.ts';
import type { OwnerEvent } from '../src/core/extension.ts';
import { owner, startPairing } from '../src/core/owner.ts';
import { enqueue } from '../src/core/queue.ts';
import { OWNER, STRANGER } from './fake-telegram.ts';
import { plainRenderer, world } from './helpers.ts';

const colours = { title: 'Which colour?', project: 'recipe-box', options: ['Green', 'Blue'], wait_seconds: 0 };

test('a new owner gets the open question unpicked, and the old chat’s buttons and queued work are dead', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', colours);
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  const old = it.fake.button('A · Green');
  it.fake.tap('A · Green');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === '✓ A · Green'), 'the pick');
  // Queued for the first owner and not yet run when the bot changes hands.
  const { ctx } = it.service.core;
  ctx.store.run("INSERT INTO jobs(lane,kind,payload,status,not_before) VALUES('chat','text',?,'pending',?)", JSON.stringify({ text: 'For the first owner only' }), Date.now() + 60_000);
  it.fake.chat.clear();
  const before = it.fake.calls.length;

  const { code } = startPairing(ctx.store, Date.now());
  it.fake.send(STRANGER, { text: code });
  await it.fake.until(() => it.fake.buttons().length, 'the card again');

  const after_ = it.fake.calls.slice(before);
  assert.deepEqual(after_.filter((c) => c.method.startsWith('send')).map((c) => c.params.chat_id), [STRANGER.id, STRANGER.id]);
  assert.deepEqual(it.fake.buttons().map((b) => b.text).slice(0, 2), ['A · Green', 'B · Blue']);
  assert.equal(ctx.store.get("SELECT 1 FROM jobs WHERE payload LIKE '%first owner%'"), undefined);
  const presses = it.fake.sent('answerCallbackQuery').length;
  it.fake.press(old.data, old.messageId, OWNER);
  it.fake.press(old.data, old.messageId, STRANGER);
  await it.fake.until(() => it.fake.sent('answerCallbackQuery').length > presses, 'the new owner’s press');
  assert.equal(it.fake.sent('answerCallbackQuery').length, presses + 1);
  assert.match(it.fake.sent('answerCallbackQuery').at(-1)!.params.text, /out of date/);
  assert.equal((await it.call(agent, 'collect', { question_id: asked.question_id, wait_seconds: 0 })).status, 'waiting');
});

test('another bot’s token forgets the owner and what was queued for them', async () => {
  const it = await world();
  after(() => it.close());
  const { ctx } = it.service.core;
  ctx.store.tx(() => enqueue(ctx, 'refresh', { id: 1 }));
  ctx.store.run("UPDATE jobs SET status='failed'");
  replaceToken(it.home, ctx.store, '999:AAHotherOtherOtherOtherOtherOther_0x2');
  assert.equal(owner(ctx.store), undefined);
  assert.equal(ctx.store.get('SELECT 1 FROM jobs'), undefined);
  assert.equal(ctx.store.get('SELECT 1 FROM messages'), undefined);
});

test('disconnecting closes the open question and says so to its asker', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', colours);
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  await disconnect(it.home, it.service.core.ctx.store);
  const out = await it.call(agent, 'collect', { question_id: asked.question_id, wait_seconds: 0 });
  assert.deepEqual([out.status, out.note], ['closed', 'NudgeDeck was disconnected before this was answered.']);
});

/* Intent, from the review: only one process listens to the bot, whatever a status call would have said. */
test('a second service cannot start while one runs, and can once it stops', async () => {
  const it = await world();
  after(() => it.close());
  await assert.rejects(startService(it.home, { renderer: plainRenderer }), AlreadyRunning);
  assert.equal(await startIfAlone(it.home, { renderer: plainRenderer }), undefined);
  await it.service.close();
  const next = await startIfAlone(it.home, { renderer: plainRenderer, log: () => {} });
  assert.ok(next);
  it.service = next;
});

const merge = { origin: { tool: 'Infinitary' }, title: 'Merge it?', questions: [{ name: 'why', label: 'Why?', kind: 'text' as const }] };

/* Intent, from the review: words written to an earlier or closed question never reach the current one. */
test('a reply to the writing prompt of a replaced or closed question is turned away', async () => {
  const it = await world();
  after(() => it.close());
  const host = it.service.core.host('test-bridge');
  const prompt = () => [...it.fake.chat.values()].filter((m) => m.params.reply_markup?.force_reply).at(-1)!.id;
  const refused = () => it.fake.texts().filter((t) => t === 'That question no longer takes answers, so your words were not added.').length;

  const card = host.ask(merge);
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  it.fake.tap('✎ Write your answer');
  await it.fake.until(() => it.fake.sent('sendMessage').length, 'the prompt');
  const first = prompt();
  host.revise(card.id, { ...merge, title: 'Merge version 2?' });
  it.fake.send(OWNER, { text: 'For the first version' }, first);
  await it.fake.until(() => refused() === 1, 'the refusal for the replaced version');

  await it.fake.until(() => it.fake.button('✎ Write your answer').messageId > first, 'the new card');
  it.fake.tap('✎ Write your answer');
  await it.fake.until(() => prompt() > first, 'the second prompt');
  host.close(card.id, 'Answered on the computer.');
  it.fake.send(OWNER, { text: 'After it closed' }, prompt());
  await it.fake.until(() => refused() === 2, 'the refusal after closing');
  assert.deepEqual(host.card(card.id)!.replies, []);
  assert.equal(it.service.core.ctx.store.get<{ draft: string }>('SELECT draft FROM cards WHERE id=?', card.id)!.draft.includes('first version'), false);
});

/* Intent, from the review: an answer is handed over as it was given, even if the card changed before anyone listened. */
test('a listener that comes late gets the answered version and its answer', async () => {
  const it = await world();
  after(() => it.close());
  const host = it.service.core.host('test-bridge');
  const spec = { origin: { tool: 'Infinitary' }, title: 'Merge it?', actions: [{ id: 'merge', label: 'Merge' }] };
  const card = host.ask(spec);
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  it.fake.tap('Merge');
  await it.fake.until(() => it.service.core.ctx.store.get('SELECT 1 FROM events'), 'the answer');
  host.revise(card.id, { ...spec, title: 'Merge version 2?' });

  const heard: OwnerEvent[] = [];
  host.listen(async (event) => void heard.push(event));
  await it.fake.until(() => heard.length, 'the event');
  const [event] = heard;
  assert.ok(event.kind === 'answer');
  assert.deepEqual([event.card.version, event.card.spec.title, event.card.answer?.action], [1, 'Merge it?', 'merge']);
});

/* Intent, from the review: stopping the service ends every wait at once. */
test('a call waiting for an answer returns when the service stops', async () => {
  const it = await world();
  after(() => it.close());
  const waiting = it.call(await it.client(), 'ask', { ...colours, wait_seconds: 60 });
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  const began = Date.now();
  await it.restart();
  assert.equal((await waiting).status, 'waiting');
  assert.ok(Date.now() - began < 5000);
});

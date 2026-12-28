/* Intent: whoever owns the bot now gets the open questions, and only what was meant for them. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { startIfAlone, startService } from '../src/cli/service.ts';
import { disconnect, replaceToken } from '../src/core/account.ts';
import { AlreadyRunning } from '../src/core/config.ts';
import type { OwnerEvent } from '../src/core/extension.ts';
import { owner, startPairing } from '../src/core/owner.ts';
import { enqueue } from '../src/core/queue.ts';
import { OWNER, STRANGER, TOKEN } from './fake-telegram.ts';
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

/* Intent: one process listens to the bot, since Telegram allows one. */
test('a second service cannot start while one runs, and can once it stops', async () => {
  const it = await world();
  after(() => it.close());
  // A second service that wrongly starts is closed again, so the test fails instead of hanging.
  const second = startService(it.home, { renderer: plainRenderer, log: () => {} });
  second.then(
    (started) => started.close(),
    () => {},
  );
  await assert.rejects(second, AlreadyRunning);
  const alone = await startIfAlone(it.home, { renderer: plainRenderer, log: () => {} });
  await alone?.close();
  assert.equal(alone, undefined);
  await it.service.close();
  const next = await startIfAlone(it.home, { renderer: plainRenderer, log: () => {} });
  assert.ok(next);
  it.service = next;
});

const merge = { origin: { tool: 'Infinitary' }, title: 'Merge it?', questions: [{ name: 'why', label: 'Why?', kind: 'text' as const }] };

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

/* Intent: a message that had not gone out when the bot was disconnected reaches no later owner and is never reported as delivered. */
test('disconnecting while a message and a file are on their way delivers neither later and says so', async (t) => {
  const it = await world();
  after(() => it.close());
  const folder = mkdtempSync(join(tmpdir(), 'nudgedeck-handover-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const report = join(folder, 'report.txt');
  writeFileSync(report, 'results');
  const { store } = it.service.core.ctx;
  const host = it.service.core.host('mcp');
  const origin = { tool: 'claude-code' };

  const release = it.fake.hold('sendMessage');
  const first = host.tell(origin, 'Already on its way');
  await it.fake.until(() => it.fake.sent('sendMessage').length, 'the first message to leave');
  const second = host.tell(origin, 'Still waiting');
  const queued = await host.sendFiles(origin, [report], {});
  const copying = host.sendFiles(origin, [report], {});
  await disconnect(it.home, store);
  release();

  assert.deepEqual((await copying).sent, []);
  assert.deepEqual((await copying).refused, [{ path: report, reason: 'NudgeDeck was disconnected' }]);
  const lost = { state: 'failed', reason: 'NudgeDeck was disconnected before this was sent.' };
  assert.deepEqual(await host.delivery(second, 5000), lost);
  assert.deepEqual(await host.delivery(queued.queued, 5000), lost);
  assert.deepEqual(await host.delivery(first, 5000), { state: 'delivered' });
  assert.deepEqual(readdirSync(it.home.outgoing), []);

  it.home.saveToken(TOKEN);
  const { code } = startPairing(store, Date.now());
  it.fake.send(OWNER, { text: code });
  await it.fake.until(() => it.fake.texts().some((text) => text.startsWith('You are now the owner')), 'the new pairing');
  await host.delivery(host.tell(origin, 'After reconnecting'), 5000);
  assert.deepEqual(
    it.fake.sent('sendMessage').map((c) => c.params.text.split('\n')[1]),
    ['Already on its way', '', 'After reconnecting'],
  );
  assert.equal(it.fake.sent('sendDocument').length, 0);
});

test('tool messages under way when the owner moves arrive once, after their question', async (t) => {
  const it = await world();
  after(() => it.close());
  const folder = mkdtempSync(join(tmpdir(), 'nudgedeck-handover-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const report = join(folder, 'report.txt');
  writeFileSync(report, 'results');
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', colours);
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  it.fake.calls.length = 0;
  const { store } = it.service.core.ctx;

  const release = it.fake.hold('sendMessage');
  const tell = (message: string) => it.call(agent, 'tell', { message, project: 'recipe-box', question_id: asked.question_id });
  const first = tell('Sent during the move');
  await it.fake.until(() => it.fake.sent('sendMessage').length, 'the first message to leave');
  const second = tell('Waiting its turn');
  await it.fake.until(() => store.get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE kind='text'")!.n === 2, 'the second to be queued');
  const { code } = startPairing(store, Date.now());
  it.fake.send(STRANGER, { text: code });
  await it.fake.until(() => owner(store)?.chatId === STRANGER.id, 'the new owner');
  release();

  assert.equal((await first).delivery, 'delivered');
  assert.equal((await second).delivery, 'delivered');
  const sent = it.fake.calls.filter((c) => c.method.startsWith('send'));
  assert.deepEqual(
    sent.map((c) => [c.method, c.params.chat_id, c.params.text?.split('\n').at(-1)]),
    [
      ['sendMessage', OWNER.id, 'Sent during the move'],
      ['sendMessage', STRANGER.id, 'Tap the buttons under a question, then check your answers and send them. Reply to a question to add words or files to it.'],
      ['sendRichMessage', STRANGER.id, undefined],
      ['sendMessage', STRANGER.id, 'Waiting its turn'],
    ],
  );
  const question = it.fake.button('A · Green').messageId;
  assert.equal(sent[3].params.reply_parameters.message_id, question);
});

/* Intent: a service that fails to start leaves nothing listening, so the next start works. */
test('a start that fails after the listeners are up, or between them, leaves neither behind', async () => {
  const it = await world();
  after(() => it.close());
  await it.service.close();
  const broken = { name: 'broken', start: async () => Promise.reject(new Error('the extension did not start')) };
  await assert.rejects(startService(it.home, { renderer: plainRenderer, log: () => {}, extensions: [broken] }), /did not start/);
  const reached = await new Promise<boolean>((resolve) => {
    const socket = connect(it.home.socket, () => (socket.destroy(), resolve(true)));
    socket.on('error', () => resolve(false));
  });
  assert.equal(reached, false);

  // A folder where the private socket belongs stops the second listener after the first is up.
  const probe = createServer();
  const port = await new Promise<number>((resolve) => probe.listen(0, '127.0.0.1', () => resolve((probe.address() as AddressInfo).port)));
  await new Promise((resolve) => probe.close(resolve));
  it.home.saveConfig({ port });
  mkdirSync(it.home.socket);
  await assert.rejects(startService(it.home, { renderer: plainRenderer, log: () => {} }));
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve()));
  });
  rmSync(it.home.socket, { recursive: true });
  it.service = await startService(it.home, { renderer: plainRenderer, log: () => {} });
});

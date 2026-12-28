/* Intent: whoever owns the bot now gets the open questions, and only what was meant for them. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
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
import { Store } from '../src/core/store.ts';
import { operations } from '../src/mcp/operations.ts';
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

// Telegram allows only one listener to a bot.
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
  // With Telegram and unanswered: it may still arrive, so it is not yet called unsent.
  const unanswered = await host.delivery(first, 200);
  // Released before the check, so a failure here ends the test instead of holding the service open.
  release();
  assert.deepEqual(unanswered, { state: 'queued' });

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
  const file = it.call(agent, 'send_file', { paths: [report], project: 'recipe-box', question_id: asked.question_id });
  await it.fake.until(() => store.get("SELECT 1 FROM jobs WHERE kind='files'"), 'the file to be queued');
  const { code } = startPairing(store, Date.now());
  it.fake.send(STRANGER, { text: code });
  await it.fake.until(() => owner(store)?.chatId === STRANGER.id, 'the new owner');
  release();

  assert.equal((await first).delivery, 'delivered');
  assert.equal((await second).delivery, 'delivered');
  assert.equal((await file).delivery, 'delivered');
  const sent = it.fake.calls.filter((c) => c.method.startsWith('send'));
  assert.deepEqual(
    sent.map((c) => [c.method, c.params.chat_id, c.params.text?.split('\n').at(-1)]),
    [
      ['sendMessage', OWNER.id, 'Sent during the move'],
      ['sendMessage', STRANGER.id, 'Tap the buttons under a question, then check your answers and send them. Reply to a question to add words or files to it.'],
      ['sendRichMessage', STRANGER.id, undefined],
      ['sendMessage', STRANGER.id, 'Waiting its turn'],
      ['sendDocument', STRANGER.id, undefined],
    ],
  );
  const question = it.fake.button('A · Green').messageId;
  assert.equal(sent[3].params.reply_parameters.message_id, question);
  assert.equal(sent[4].params.reply_parameters.message_id, question);
});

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

test('a send cut off by a stop and then disconnected is not tried again, and may have arrived', async () => {
  const it = await world();
  after(() => it.close());
  const { store } = it.service.core.ctx;
  // As a process killed during the send leaves it.
  const { id } = store.run("INSERT INTO jobs(lane,kind,payload,status) VALUES('chat','text',?,'sending')", JSON.stringify({ text: 'Cut off', origin: { tool: 'claude-code' } }));
  await disconnect(it.home, store);
  await it.restart();
  it.home.saveToken(TOKEN);
  const { code } = startPairing(it.service.core.ctx.store, Date.now());
  it.fake.send(OWNER, { text: code });
  await it.fake.until(() => it.fake.texts().some((text) => text.startsWith('You are now the owner')), 'the new pairing');

  assert.deepEqual(await it.service.core.host('mcp').delivery([id], 5000), {
    state: 'failed',
    reason: 'NudgeDeck was disconnected while this was being sent, so it may have arrived.',
  });
  assert.equal(it.fake.sent('sendMessage').some((c) => c.params.text === 'Cut off'), false);
});

const OTHER_BOT = '999:AAHotherOtherOtherOtherOtherOther_0x2';

test('a tool’s message and file under way when the bot is replaced reach the new bot’s owner once, in order', async (t) => {
  const it = await world();
  after(() => it.close());
  it.fake.tokens.add(OTHER_BOT);
  const folder = mkdtempSync(join(tmpdir(), 'nudgedeck-handover-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const report = join(folder, 'report.txt');
  writeFileSync(report, 'results');
  // The command that replaces the token has its own connection to the database.
  const command = new Store(it.home.database);
  t.after(() => command.close());
  const host = it.service.core.host('mcp');
  const origin = { tool: 'claude-code' };

  const release = it.fake.hold('sendMessage');
  const first = host.tell(origin, 'Under way');
  await it.fake.until(() => it.fake.sent('sendMessage').length, 'the message to leave');
  const file = await host.sendFiles(origin, [report], {});
  replaceToken(it.home, command, OTHER_BOT);
  release();
  assert.deepEqual(await host.delivery(first, 5000), { state: 'delivered' });
  assert.deepEqual(await host.delivery(file.queued, 200), { state: 'queued' });
  const { code } = startPairing(command, Date.now());
  it.fake.send(STRANGER, { text: code });

  assert.deepEqual(await host.delivery(file.queued, 10_000), { state: 'delivered' });
  await it.fake.until(() => it.fake.sent('sendMessage').length === 2, 'the welcome');
  assert.deepEqual(
    it.fake.calls.filter((c) => c.method.startsWith('send')).map((c) => [c.method, c.bot, Number(c.params.chat_id)]),
    [
      ['sendMessage', TOKEN.split(':')[0], OWNER.id],
      ['sendMessage', OTHER_BOT.split(':')[0], STRANGER.id],
      ['sendDocument', OTHER_BOT.split(':')[0], STRANGER.id],
    ],
  );
});

test('another process cannot slip a change in while work is claimed or a file is admitted', async (t) => {
  const it = await world();
  after(() => it.close());
  const folder = mkdtempSync(join(tmpdir(), 'nudgedeck-handover-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const report = join(folder, 'report.txt');
  writeFileSync(report, 'results');
  const other = new Store(it.home.database);
  t.after(() => other.close());
  // Refused at once rather than after a wait that would hold up the very step under test.
  other.db.exec('PRAGMA busy_timeout=0');
  const attempt = (): string => {
    try {
      other.setMeta('outsider', '1');
      return 'written';
    } catch {
      return 'locked';
    }
  };
  const { store } = it.service.core.ctx;
  const claimed: string[] = [];
  const counted: string[] = [];
  const run = store.run.bind(store);
  const meta = store.meta.bind(store);
  store.run = (sql, ...args) => {
    if (sql.startsWith("UPDATE jobs SET status='sending'")) claimed.push(attempt());
    return run(sql, ...args);
  };
  store.meta = (key) => {
    if (key === 'disconnects') counted.push(attempt());
    return meta(key);
  };
  const host = it.service.core.host('mcp');
  const file = await host.sendFiles({ tool: 'claude-code' }, [report], {});
  await host.delivery(file.queued, 5000);

  assert.deepEqual([counted[0], claimed[0]], ['locked', 'locked']);
});

test('an album cleared by another process before it is read is skipped', async (t) => {
  const it = await world();
  after(() => it.close());
  const other = new Store(it.home.database);
  t.after(() => other.close());
  const { store } = it.service.core.ctx;
  let cleared = false;
  const all = store.all.bind(store);
  store.all = <T,>(sql: string, ...args: Parameters<typeof all> extends [string, ...infer R] ? R : never): T[] => {
    const rows = all<T>(sql, ...args);
    if (sql.includes('GROUP BY group_id') && rows.length) {
      other.run('DELETE FROM albums');
      cleared = true;
    }
    return rows;
  };
  it.fake.send(OWNER, { media_group_id: 'g1', document: { file_id: it.fake.stored(Buffer.from('a')), file_name: 'a.txt', file_size: 1 } });
  await it.fake.until(() => cleared, 'the group to be listed');
  await it.service.core.host('mcp').delivery(it.service.core.host('mcp').tell({ tool: 'claude-code' }, 'Still running'), 5000);

  assert.equal(it.fake.texts().at(-1)!.split('\n').at(-1), 'Still running');
});

// Intent (review finding, under the owner-only rule): a chat id belongs to the bot it was read with.
test('work claimed just before another process replaces the bot is still sent by the bot that knows its chat', async (t) => {
  const it = await world();
  after(() => it.close());
  it.fake.tokens.add(OTHER_BOT);
  const command = new Store(it.home.database);
  t.after(() => command.close());
  const { store } = it.service.core.ctx;
  const meta = store.meta.bind(store);
  let replaced = false;
  await it.fake.until(() => !store.get('SELECT 1 FROM jobs'), 'the welcome to be done with');
  it.service.core.host('mcp').tell({ tool: 'claude-code' }, 'For the first bot');
  // Set before the job is claimed, which happens once this turn ends.
  store.meta = (key) => {
    const value = meta(key);
    // The job reads its owner after it was claimed; the other process acts right then.
    if (key === 'owner' && !replaced && store.get("SELECT 1 FROM jobs WHERE status='sending' AND kind='text'")) {
      replaced = true;
      replaceToken(it.home, command, OTHER_BOT);
    }
    return value;
  };

  await it.fake.until(() => it.fake.sent('sendMessage').length, 'the message');

  const [sent] = it.fake.sent('sendMessage');
  assert.deepEqual([sent.bot, sent.params.chat_id], [TOKEN.split(':')[0], OWNER.id]);
});

// Intent (review finding): a file path belongs to the bot that gave it, and an earlier owner's download stops.
test('a download under way when the bot is replaced is not fetched', async (t) => {
  const it = await world();
  after(() => it.close());
  it.fake.tokens.add(OTHER_BOT);
  const command = new Store(it.home.database);
  t.after(() => command.close());
  const { ctx } = it.service.core;
  it.service.core.host('test-bridge').listen(async () => {}, { messages: true });

  const release = it.fake.hold('getFile');
  it.fake.send(OWNER, { document: { file_id: it.fake.stored(Buffer.from('a')), file_name: 'a.txt', file_size: 1 } });
  await it.fake.until(() => it.fake.sent('getFile').length, 'the file to be looked up');
  replaceToken(it.home, command, OTHER_BOT);
  const settled = once(ctx.signal, 'settled');
  release();
  await settled;

  const fetched = readdirSync(it.home.received, { recursive: true }).map(String);
  assert.equal(fetched.some((name) => name.endsWith('a.txt')), false);
});

// Intent: the user's brief, "nothing is silently lost", and review findings on honest status and private copies.
test('a file cut off by a disconnect is reported as unconfirmed and its copy is removed', async (t) => {
  const it = await world();
  after(() => it.close());
  const folder = mkdtempSync(join(tmpdir(), 'nudgedeck-handover-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const report = join(folder, 'report.txt');
  writeFileSync(report, 'results');
  const { store } = it.service.core.ctx;
  const tools = operations(it.service.core.host('mcp'));

  it.fake.fail('sendDocument', 500, 'Internal Server Error');
  const release = it.fake.hold('sendDocument');
  const sending = tools.send_file({ paths: [report], project: 'recipe-box' }, 'claude-code');
  await it.fake.until(() => it.fake.sent('sendDocument').length, 'the upload');
  await disconnect(it.home, store);
  release();

  assert.equal(
    (await sending).note,
    'Telegram has not confirmed all of it. NudgeDeck was disconnected while this was being sent, so it may have arrived.',
  );
  assert.deepEqual(readdirSync(it.home.outgoing), []);
  it.home.saveToken(TOKEN);
});

// Intent (review finding): a wait that runs out says only that nothing is confirmed, with no promise of a retry.
test('a message still unanswered when the wait ends is called unconfirmed and nothing more', async () => {
  const it = await world();
  after(() => it.close());
  const tools = operations(it.service.core.host('mcp'));
  const release = it.fake.hold('sendMessage');
  const out = await tools.tell({ message: 'Done', project: 'recipe-box' }, 'claude-code', AbortSignal.timeout(200));
  release();

  assert.equal(out.note, 'Telegram has not confirmed it yet.');
});

test('a copy left by a process killed while sending it, then disconnected, is removed at the next start', async () => {
  const it = await world();
  after(() => it.close());
  const { store } = it.service.core.ctx;
  await it.service.close();
  const staged = join(it.home.outgoing, 'send-killed');
  mkdirSync(staged);
  writeFileSync(join(staged, 'report.txt'), 'results');
  const command = new Store(it.home.database);
  const payload = { files: [{ name: 'report.txt', path: join(staged, 'report.txt'), size: 7 }], caption: 'claude-code', origin: { tool: 'claude-code' } };
  command.run("INSERT INTO jobs(lane,kind,payload,status) VALUES('chat','files',?,'sending')", JSON.stringify(payload));
  await disconnect(it.home, command);
  command.close();
  it.service = await startService(it.home, { renderer: plainRenderer, log: () => {} });

  assert.deepEqual(readdirSync(it.home.outgoing), []);
});

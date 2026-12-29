/* Intent: the approved Infinitary bridge part sends only front cards, mirrors their lifecycle and keeps owner actions outside MCP. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { infinitaryExtension } from '../src/infinitary/bridge.ts';
import { BrowserRenderer } from '../src/core/render/renderer.ts';
import { attachments } from '../src/infinitary/files.ts';
import { Home } from '../src/core/config.ts';
import { diagnose } from '../src/infinitary/diagnostic.ts';
import { startPairing } from '../src/core/owner.ts';
import { OWNER, STRANGER } from './fake-telegram.ts';
import { world } from './helpers.ts';

const initial = JSON.parse(readFileSync(new URL('./fixtures/infinitary-front-card.json', import.meta.url), 'utf8'));
const editedOffer = 'aed48725-beed-4e73-8ead-0485bb029756';
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const OUT = process.env.NUDGEDECK_BRIDGE_EVIDENCE;

function proof(name: string, value: Buffer | string): void {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, name), value);
}

function replay(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'nudgedeck-axi-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exe = join(dir, 'infinitary-axi');
  copyFileSync(new URL('./fixtures/infinitary-axi-replay.mjs', import.meta.url), `${exe}.mjs`);
  writeFileSync(exe, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$0.mjs" "$@"\n`);
  chmodSync(exe, 0o700);
  const state = {
    projects: [{ id: 'project-route-planning', name: 'Route planning', key: 'ROUTE' }],
    tasks: [
      { id: 'task-route-map', key: 'ROUTE-7', projectId: 'project-route-planning', title: 'Update the route map', status: 'active' },
      { id: 'task-route-budget', key: 'ROUTE-9', projectId: 'project-route-planning', title: 'Review the route budget', status: 'active', waitingCardId: 'card-route-budget' },
      { id: 'task-route-export', key: 'ROUTE-8', projectId: 'project-route-planning', title: 'Export the printout', status: 'done' },
    ],
    cards: [
      { ...initial, place: 'on_stack' },
      { ...initial, id: 'card-set-aside', title: 'Draft fare proposal', place: 'aside', actions: [{ id: 'fare', label: 'Approve fare proposal' }] },
      { ...initial, id: 'card-waiting', title: 'Pending route budget', place: 'waiting', actions: [{ id: 'budget', label: 'Approve route budget' }] },
      { ...initial, id: 'card-ended', title: 'Last month’s map', place: 'ended', actions: [{ id: 'last', label: 'Approve last month’s map' }] },
      { ...initial, id: 'card-assembly-row', title: 'Automation row', place: 'inside', actions: [{ id: 'row', label: 'Approve automation row' }] },
    ],
    threads: {} as Record<string, unknown[]>,
    rounds: [] as unknown[],
    problem: '', refuseTask: false, holdReply: false,
  };
  const save = () => {
    writeFileSync(join(dir, 'next.json'), JSON.stringify(state));
    renameSync(join(dir, 'next.json'), join(dir, 'replay.json'));
  };
  const requests = (channel?: string): { channel: string; args: any[] }[] => {
    let content: string;
    try { content = readFileSync(join(dir, 'requests.jsonl'), 'utf8'); } catch { return []; }
    return content.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((row) => !channel || row.channel === channel);
  };
  save();
  return { dir, exe, state, save, requests, extension: infinitaryExtension({ ownerSession: 1, command: exe, interval: 180 }) };
}

async function tapWhen(it: Awaited<ReturnType<typeof world>>, label: string | RegExp) {
  await it.fake.until(() => it.fake.buttons().some((b) => typeof label === 'string' ? b.text === label : label.test(b.text)), String(label));
  it.fake.tap(label);
}

async function use(t: TestContext, app: ReturnType<typeof replay>, draw: boolean | 'text' = false) {
  const chromeHome = draw === true ? mkdtempSync(join(tmpdir(), 'nudgedeck-index-')) : undefined;
  if (chromeHome) t.after(() => rmSync(chromeHome, { recursive: true, force: true }));
  const it = await world({ extensions: [app.extension], ...(chromeHome ? { renderer: new BrowserRenderer(new Home(chromeHome)) } : draw === 'text' ? { renderer: { async draw() { throw new Error('No browser available.'); }, async close() {} } } : {}) });
  t.after(() => it.close());
  await it.restart();
  return it;
}

function inspectChat(it: Awaited<ReturnType<typeof world>>) {
  return [...it.fake.chat.values()].map(({ id, params }) => ({ id, text: params.text, rich: params.rich_message?.blocks, reply: params.reply_parameters?.message_id }));
}

test('front card uses Index, refuses stale buttons, preserves an unseen action, and forwards the shown offer and thread', async (t) => {
  const app = replay(t);
  const it = await use(t, app, true);
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Keep the updated map'), 'the front map card');
  const old = it.fake.button('Keep the updated map');
  assert.deepEqual(it.fake.buttons().filter((b) => b.data.startsWith('a:')).map((b) => b.text), ['Keep the updated map']);
  const rich = it.fake.sent('sendRichMessage')[0];
  assert.ok(Object.values(rich.files).some((file) => file.bytes.readUInt32BE(16) === 1080), 'Index is drawn at 360 CSS px and 3×');
  for (const [i, file] of Object.values(rich.files).entries()) proof(`index-card-${i}.png`, file.bytes);
  proof('index-card-chat.json', JSON.stringify(inspectChat(it), null, 2));

  await tapWhen(it, 'Keep the updated map');
  await it.fake.until(() => it.fake.texts().some((line) => line.includes('“What should the printout show?” is required')), 'the required field reminder');
  assert.equal(app.requests('inf:cards:act').length, 0);
  await tapWhen(it, 'Change');
  await tapWhen(it, '☐ A · Evening');
  await tapWhen(it, '☑ A · Evening');
  await tapWhen(it, 'Keep the updated map');
  await it.fake.until(() => it.fake.texts().some((line) => line.includes('Which runs should be printed?\n→ nothing chosen')), 'explicitly cleared optional default');
  await tapWhen(it, 'Change');
  it.fake.send(OWNER, { text: 'Does the printout still show the evening run?' }, old.messageId);
  await it.fake.until(() => app.requests('inf:cards:reply').length, 'the reply at the owner command');
  assert.deepEqual(app.requests('inf:cards:reply')[0].args, [initial.id, { text: 'Does the printout still show the evening run?' }]);
  app.state.threads[initial.id] = [{ id: 'map-thread-12', cardId: initial.id, who: 'crewmate', text: 'Yes, the evening run stays on the printout.', at: 1798391980606 }];
  app.save();
  await it.fake.until(() => it.fake.texts().some((line) => line.includes('the evening run stays')), 'the author reply in Telegram');
  assert.equal(inspectChat(it).find((row) => row.text?.includes('the evening run stays'))?.reply, old.messageId);

  app.state.cards[0] = { ...app.state.cards[0], offerId: editedOffer, actions: [{ id: 'scope-recheck', label: 'Double-check print coverage', variant: 'danger', default: true, effect: { kind: 'new-map-check' } }] };
  app.save();
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Double-check print coverage'), 'the new button kind');
  assert.ok(!it.fake.buttons().some((b) => b.text === old.text));
  it.fake.press(old.data, old.messageId);
  await it.fake.until(() => it.fake.sent('answerCallbackQuery').some((row) => /out of date/i.test(row.params.text ?? '')), 'old button rejected');
  assert.equal(app.requests('inf:cards:act').length, 0);
  await tapWhen(it, /A · One line per stop/);
  await tapWhen(it, 'Double-check print coverage');
  await tapWhen(it, 'Send: Double-check print coverage');
  assert.equal(app.requests('inf:cards:act').length, 0);
  await tapWhen(it, 'Yes, Double-check print coverage');
  await it.fake.until(() => app.requests('inf:cards:act').length, 'the versioned press');
  const [id, action, source, value, shown] = app.requests('inf:cards:act')[0].args;
  assert.equal(id, initial.id);
  assert.equal(action, 'scope-recheck');
  assert.equal(source, 'chrome');
  assert.deepEqual(value.answers, [
    { name: 'print', values: ['lines'], labels: ['One line per stop'], changed: true },
    { name: 'run', values: ['evening'], labels: ['Evening'], changed: false, skipped: true },
  ]);
  assert.equal(shown.offerId, editedOffer);
  assert.equal(shown.lifecycleId, initial.lifecycleId);
  await it.fake.until(() => !it.fake.buttons().length, 'answers removed the buttons');
  proof('card-lifecycle.json', JSON.stringify({ requests: app.requests(), chat: inspectChat(it) }, null, 2));
});

test('a computer answer closes Telegram, while MCP and hook hosts cannot read or act on the Infinitary card', async (t) => {
  const app = replay(t);
  const it = await use(t, app);
  await it.fake.until(() => it.fake.buttons().length, 'the map card');
  const button = it.fake.button('Keep the updated map');
  const id = Number(button.data.split(':')[1]);
  const client = await it.client('infinitary');
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), ['ask', 'collect', 'send_file', 'tell']);
  await assert.rejects(it.call(client, 'collect', { question_id: id }), /There is no question/);
  await assert.rejects(it.call(client, 'tell', { message: 'Keep it', project: 'Route planning', question_id: id }), /There is no question/);
  const http = await fetch(`http://127.0.0.1:${it.service.port}/api/collect`, {
    method: 'POST', headers: { authorization: `Bearer ${it.home.toolKey('infinitary')}`, 'content-type': 'application/json' },
    body: JSON.stringify({ input: { question_id: id } }),
  });
  assert.equal(http.status, 400);
  assert.match(await http.text(), /There is no question/);
  const hook = it.service.core.host('claude-code');
  assert.equal(hook.card(id), undefined);
  assert.throws(() => hook.close(id, 'Keep it'), /There is no question/);
  it.fake.press(button.data, button.messageId, STRANGER);
  app.state.cards[0].place = 'ended';
  app.save();
  await it.fake.until(() => JSON.stringify(inspectChat(it)).includes('Answered in Infinitary: Keep the updated map.'), 'the external closure');
  assert.equal(it.fake.buttons().length, 0);
  assert.deepEqual(app.requests('inf:cards:act'), []);
  proof('isolation-and-closure.json', JSON.stringify({ mcp: (await client.listTools()).tools.map((tool) => tool.name), hookRead: hook.card(id) ?? null, chat: inspectChat(it) }, null, 2));
});

test('orders and task actions stay on the owner command and pass refusals through', async (t) => {
  const app = replay(t);
  app.state.cards[0].place = 'aside';
  app.save();
  const it = await use(t, app, 'text');
  const order = it.fake.send(OWNER, { text: 'Please prepare the updated map for the drivers.' });
  await it.fake.until(() => it.fake.texts().some((line) => line.includes('NudgeDeck added:')), 'the first mate message notice');
  const sent = app.requests('inf:converse')[0].args[0].text;
  assert.match(sent, /^Please prepare the updated map for the drivers\.\n\nPlease attach any finished files to an Infinitary card so I can receive them in Telegram\. \(NudgeDeck reference: [a-f0-9-]+\)$/);
  await it.restart();
  app.state.rounds = [
    { kind: 'message', at: Date.now(), id: 'foreign-round', you: sent, reply: { text: 'This answer is for the desktop.' } },
    { kind: 'message', through: 'command', at: Date.now(), id: 'map-order-round', you: sent, reply: { text: 'The updated map is ready to print.' } },
  ];
  app.save();
  await it.fake.until(() => it.fake.texts().some((line) => line.endsWith('The updated map is ready to print.')), 'the delayed reply after restart');
  assert.equal(inspectChat(it).find((row) => row.text?.endsWith('The updated map is ready to print.'))?.reply, order);
  assert.ok(!it.fake.texts().some((line) => line.endsWith('This answer is for the desktop.')));

  it.fake.send(OWNER, { text: '/tasks' });
  await tapWhen(it, /A · ROUTE-7/);
  const boardText = it.fake.texts().join('\n');
  assert.match(boardText, /ROUTE-7 Update the route map · Working/);
  assert.match(boardText, /ROUTE-9 Review the route budget · Waiting for you/);
  assert.match(boardText, /ROUTE-8 Export the printout · Finished/);
  await tapWhen(it, /✎ Write your answer$/);
  const steerPrompt = () => [...it.fake.chat.values()].find((m) => m.params.reply_markup?.force_reply && m.params.text?.includes('What should the task do?'));
  await it.fake.until(steerPrompt, 'the steer input prompt');
  const prompt = steerPrompt()!;
  it.fake.send(OWNER, { text: 'Print the updated map with the evening run.' }, prompt.id);
  await tapWhen(it, 'Steer');
  await tapWhen(it, 'Send: Steer');
  await it.fake.until(() => app.requests('inf:task:steer').length, 'task instruction at the command');
  assert.deepEqual(app.requests('inf:task:steer')[0].args, ['task-route-map', 'Print the updated map with the evening run.', {}]);

  for (const [button, id] of [['Stop', 'stop-task'], ['Continue', 'continue-task']]) {
    it.fake.send(OWNER, { text: '/tasks ROUTE-7' });
    await tapWhen(it, /A · ROUTE-7/);
    await tapWhen(it, button);
    await tapWhen(it, `Send: ${button}`);
    if (button === 'Stop') await tapWhen(it, 'Yes, Stop');
    await it.fake.until(() => app.requests('inf:task:run').some((row) => row.args[1] === id), id);
  }
  assert.deepEqual(app.requests('inf:task:run').map((row) => row.args), [['task-route-map', 'stop-task', null], ['task-route-map', 'continue-task', null]]);
  app.state.refuseTask = true;
  app.save();
  it.fake.send(OWNER, { text: '/tasks ROUTE-8' });
  await tapWhen(it, /A · ROUTE-8/);
  await tapWhen(it, 'Continue');
  await tapWhen(it, 'Send: Continue');
  await it.fake.until(() => it.fake.texts().some((line) => line.endsWith('That task has already finished.')), 'the exact refusal');
  proof('orders-and-tasks.json', JSON.stringify({ requests: app.requests(), chat: inspectChat(it) }, null, 2));
});

function routePdf(padding: number): Buffer {
  const page = 'BT /F1 14 Tf 50 740 Td (Updated route map for the evening run) Tj ET\n' + '%'.padEnd(padding, ' ') + '\n';
  const parts = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${page.length} >>\nstream\n${page}endstream`];
  let body = '%PDF-1.4\n';
  const starts = parts.map((part, i) => { const at = body.length; body += `${i + 1} 0 obj\n${part}\nendobj\n`; return at; });
  const xref = body.length;
  body += `xref\n0 6\n0000000000 65535 f \n${starts.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}

test('card files are read in pieces and arrive unchanged; a bad digest is reported and never forwarded', async (t) => {
  const app = replay(t);
  const bytes = routePdf(1024 * 1024 + 128);
  writeFileSync(join(app.dir, 'route-file.pdf'), bytes);
  const offered = { id: 'route-files-1234567890abcdef1234567890abcdef', name: 'Evening route map.pdf', bytes: bytes.length, sha256: hash(bytes), path: '/kept/card-file' };
  app.state.cards[0].files = [offered];
  app.save();
  const it = await use(t, app);
  await it.fake.until(() => it.fake.sent('sendDocument').length === 1, 'the checked route file');
  const file = it.fake.sent('sendDocument')[0].files.document;
  assert.equal(file.name, 'Evening route map.pdf');
  assert.equal(hash(file.bytes), offered.sha256);
  assert.deepEqual(app.requests('inf:cards:file').map(({ args }) => args), [[initial.id, offered.id, 0], [initial.id, offered.id, 1048576]]);

  await it.restart();
  app.state.cards[0].files = [{ ...offered, sha256: 'a'.repeat(64) }];
  app.save();
  await it.fake.until(() => it.fake.texts().some((line) => /did not match its SHA-256/.test(line)), 'corrupt file refused');
  assert.equal(it.fake.sent('sendDocument').length, 1);

  const telegramPdf = routePdf(128);
  const incoming = it.fake.stored(telegramPdf);
  it.fake.send(OWNER, { document: { file_id: incoming, file_size: telegramPdf.length, file_name: 'Notes for the map.pdf', mime_type: 'application/pdf' }, caption: 'Two changes for the evening run.' });
  await it.fake.until(() => app.requests('inf:converse').length, 'Telegram document sent through published request');
  const [{ text, attachedFiles }] = app.requests('inf:converse')[0].args;
  assert.match(text, /^Two changes for the evening run\./);
  assert.equal(attachedFiles[0].name, 'Notes for the map.pdf');
  assert.equal(hash(Buffer.from(attachedFiles[0].data, 'base64')), hash(telegramPdf));
  const cardMessage = it.fake.button('Keep the updated map').messageId;
  it.fake.send(OWNER, { document: { file_id: incoming, file_size: telegramPdf.length, file_name: 'Notes for the map.pdf', mime_type: 'application/pdf' }, caption: 'Keep this with the decision.' }, cardMessage);
  await it.fake.until(() => app.requests('inf:cards:reply').length, 'Telegram document sent as thread reply');
  const [remote, reply] = app.requests('inf:cards:reply')[0].args;
  assert.equal(remote, initial.id);
  assert.equal(reply.text, 'Keep this with the decision.');
  assert.equal(hash(Buffer.from(reply.attachedFiles[0].data, 'base64')), hash(telegramPdf));
  proof('card-files.json', JSON.stringify({ reads: app.requests('inf:cards:file'), sent: { name: file.name, digest: hash(file.bytes) }, received: { name: attachedFiles[0].name, digest: hash(telegramPdf) }, threadAttachment: reply.attachedFiles[0].name, chat: inspectChat(it) }, null, 2));
});

test('attachments move only excess bytes out of the contract’s inline budgets and keep the original digest', async (t) => {
  const app = replay(t);
  const files = [routePdf(19 * 1024 * 1024), routePdf(8 * 1024 * 1024)].map((bytes, i) => {
    const name = ['Route review packet.pdf', 'Driver notes.pdf'][i];
    const path = join(app.dir, name);
    writeFileSync(path, bytes);
    return { name, size: bytes.length, sha256: hash(bytes), path };
  });
  const received = await attachments(files);
  assert.equal(received.attachedFiles?.length, 2);
  const [inline, byReference] = received.attachedFiles!;
  assert.ok('data' in inline);
  assert.equal(hash(Buffer.from(inline.data, 'base64')), files[0].sha256);
  assert.deepEqual(byReference, { kind: 'reference', name: files[1].name, bytes: files[1].size, sha256: files[1].sha256, path: files[1].path });
  proof('attachment-budget.json', JSON.stringify({ inline: { name: inline.name, bytes: files[0].size, digest: files[0].sha256 }, reference: { name: byReference.name, bytes: files[1].size, digest: files[1].sha256 } }, null, 2));
});

test('the closed app and off switch do not stop MCP; restarting never repeats an uncertain owner request', async (t) => {
  const app = replay(t);
  app.state.problem = 'off';
  app.save();
  const it = await use(t, app);
  await it.fake.until(() => it.fake.texts().some((line) => line.endsWith('Infinitary command is off in Settings → Integrations.')), 'switch refusal');
  const tools = await it.client();
  await it.call(tools, 'tell', { message: 'The map export finished.', project: 'Route planning' });
  await it.fake.until(() => it.fake.texts().some((line) => line.endsWith('The map export finished.')), 'the MCP message while switched off');
  app.state.problem = 'closed';
  app.save();
  await it.fake.until(() => it.fake.texts().some((line) => line.endsWith('Infinitary is not open, so infinitary-axi cannot reach it')), 'launcher’s app-closed words');
  app.state.problem = '';
  app.save();
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Keep the updated map'), 'the card after the app returns');
  app.state.holdReply = true;
  app.save();
  it.fake.send(OWNER, { text: 'Keep the map export until the drivers approve it.' });
  await it.fake.until(() => app.requests('inf:converse').length === 1, 'Infinitary received the order but has not confirmed it');
  app.state.holdReply = false;
  app.save();
  await it.restart();
  await it.fake.until(() => it.fake.texts().some((line) => line.includes('Infinitary did not confirm the request.')), 'unknown outcome recovered after restart');
  it.fake.send(OWNER, { text: 'Ask the drivers to check the evening run.' });
  await it.fake.until(() => it.fake.texts().some((line) => line.includes('NudgeDeck added:')), 'the first new message after restart');
  assert.deepEqual(app.requests('inf:converse').map(({ args }) => args[0].text.split('\n')[0]), [
    'Keep the map export until the drivers approve it.', 'Ask the drivers to check the evening run.',
  ]);
  assert.equal(it.fake.sent('sendRichMessage').length, 1);
  proof('recovery.json', JSON.stringify({ requests: app.requests(), chat: inspectChat(it) }, null, 2));
});

test('changing Telegram owners neither redraws the old owner’s card nor forwards orders under their Infinitary authority', async (t) => {
  const app = replay(t);
  const it = await use(t, app);
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Keep the updated map'), 'the grant-bound card');
  const { code } = startPairing(it.service.core.ctx.store, Date.now());
  it.fake.send(STRANGER, { text: `/start ${code}` });
  await it.fake.until(() => it.fake.texts().some((line) => line.includes('You are now the owner of this bot, Alex.')), 'the deliberate handover');
  it.fake.send(STRANGER, { text: 'Send the printout to the drivers.' });
  await it.fake.until(() => it.fake.texts().some((line) => line.startsWith('No connected tool takes new messages')), 'bridge detached when owner changed');
  assert.equal(it.fake.sent('sendRichMessage').length, 1);
  assert.deepEqual(app.requests('inf:converse'), []);
});

test('the read-only diagnostic draws and hashes a front card but reports no title, text, file name or digest', async (t) => {
  const app = replay(t);
  const bytes = routePdf(128);
  writeFileSync(join(app.dir, 'route-file.pdf'), bytes);
  app.state.cards[0].files = [{ id: 'route-files-1234567890abcdef1234567890abcdef', name: 'Evening route map.pdf', bytes: bytes.length, sha256: hash(bytes), path: '/kept/card-file' }];
  app.save();
  const installed = process.env.NUDGEDECK_PACKED_CLI;
  const report = installed ? JSON.parse((await promisify(execFile)(process.execPath, [installed, 'check-infinitary'], {
    env: { ...process.env, PATH: `${app.dir}:${process.env.PATH}` },
  })).stdout) : await diagnose(app.dir, app.exe);
  assert.deepEqual(report, { format: 1, launch: 'found', command: 'reachable', frontCards: 1, drawing: 'passed', file: 'verified' });
  assert.deepEqual(app.requests().map((row) => row.channel), ['inf:cards:file']);
  proof('read-only-diagnostic.json', JSON.stringify(report, null, 2));
});

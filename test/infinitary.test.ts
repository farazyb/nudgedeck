import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
/* Intent: the approved Infinitary bridge part sends only front cards, mirrors their lifecycle and keeps owner actions outside MCP. */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PNG } from 'pngjs';
import { test, type TestContext } from 'node:test';
import { infinitaryExtension } from '../src/infinitary/bridge.ts';
import { BrowserRenderer, DRAW_LIMIT } from '../src/core/render/renderer.ts';
import { attachments } from '../src/infinitary/files.ts';
import { Home } from '../src/core/config.ts';
import { closeCard } from '../src/core/cards.ts';
import { startService } from '../src/cli/service.ts';
import { CLOUD_SEND_LIMIT } from '../src/core/telegram.ts';
import { installedBrowsers } from '../src/core/render/browser.ts';
import { Store } from '../src/core/store.ts';
import { ownerCommand } from '../src/infinitary/axi.ts';
import { presentation } from '../src/infinitary/cards.ts';
import { offerInfinitary } from '../src/infinitary/setup.ts';
import { diagnose } from '../src/infinitary/diagnostic.ts';
import { generation, handOver, startPairing } from '../src/core/owner.ts';
import { FakeTelegram, OWNER, STRANGER, TOKEN } from './fake-telegram.ts';
import { answerSetup, plainRenderer, world } from './helpers.ts';

const initial = JSON.parse(readFileSync(new URL('./fixtures/infinitary-front-card.json', import.meta.url), 'utf8'));
const pictureId = 'c0ffee12-1234567890abcdef1234567890abcdef';
const pictureFilename = `${pictureId}.png`;
const editedOffer = 'aed48725-beed-4e73-8ead-0485bb029756';
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const OUT = process.env.NUDGEDECK_BRIDGE_EVIDENCE;

function proof(name: string, value: Buffer | string): void {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, name), value);
}

/** Newest first, unlike Node's own hooks: a service must stop before the folder its command writes to goes. */
function cleanups(t: TestContext) {
  const steps: (() => unknown)[] = [];
  t.after(async () => { for (const step of steps.reverse()) await step(); });
  return (step: () => unknown): void => void steps.push(step);
}

function replay(t: TestContext) {
  const after = cleanups(t);
  const dir = mkdtempSync(join(tmpdir(), 'nudgedeck-axi-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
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
    pictures: {} as Record<string, { contentType: string; data: string }>,
    rounds: [] as unknown[],
    problem: '', refuseTask: false, holdReply: false, pause: '',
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
  return { dir, exe, state, save, requests, after, extension: infinitaryExtension({ ownerSession: 1, command: exe, interval: 180 }) };
}

function addRoutePicture(app: ReturnType<typeof replay>) {
  const map = new PNG({ width: 96, height: 48 });
  for (let y = 0; y < map.height; y++) {
    for (let x = 0; x < map.width; x++) {
      const stop = [16, 40, 64, 82].some((at) => Math.abs(x - at) <= 3 && Math.abs(y - 23) <= 5);
      map.data.set(stop || (x >= 12 && x <= 85 && Math.abs(y - 23) <= 2) ? [26, 117, 186, 255] : [238, 246, 245, 255], (y * map.width + x) * 4);
    }
  }
  const bytes = PNG.sync.write(map);
  app.state.pictures[pictureFilename] = { contentType: 'image/png', data: bytes.toString('base64') };
  const card = app.state.cards[0];
  card.pictures = [{ id: pictureId, alt: 'Evening route with four marked stops', sha256: hash(bytes) }];
  card.body += `<figure><img src="app-frame://images/${pictureFilename}" alt="Evening route with four marked stops" width="96" height="48"><figcaption>Evening route with four marked stops.</figcaption></figure>`;
  app.save();
}

async function tapWhen(it: Awaited<ReturnType<typeof world>>, label: string | RegExp) {
  await it.fake.until(() => it.fake.buttons().some((b) => typeof label === 'string' ? b.text === label : label.test(b.text)), String(label));
  it.fake.tap(label);
}

async function use(t: TestContext, app: ReturnType<typeof replay>, draw: boolean | 'text' = false) {
  const chromeHome = draw === true ? mkdtempSync(join(tmpdir(), 'nudgedeck-index-')) : undefined;
  if (chromeHome) app.after(() => rmSync(chromeHome, { recursive: true, force: true }));
  const it = await world({ extensions: [app.extension], ...(chromeHome ? { renderer: new BrowserRenderer(new Home(chromeHome)) } : draw === 'text' ? { renderer: { async draw() { throw new Error('No browser available.'); }, async close() {} } } : {}) });
  app.after(() => it.close());
  // A real drawing may take the whole of the product's limit before anything is sent.
  if (draw === true) it.fake.patience = DRAW_LIMIT + 15_000;
  await it.restart();
  return it;
}

function inspectChat(it: Awaited<ReturnType<typeof world>>) {
  return [...it.fake.chat.values()].map(({ id, params }) => ({ id, text: params.text, rich: params.rich_message?.blocks, reply: params.reply_parameters?.message_id }));
}

test('front card uses Index, refuses stale buttons, preserves an unseen action, and forwards the shown offer and thread', async (t) => {
  const app = replay(t);
  addRoutePicture(app);
  app.state.cards[0].actions.push({ id: 'open-route-browser', label: 'Open route browser', effect: { kind: 'open', target: 'browser' } });
  app.save();
  const it = await use(t, app, true);
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Keep the updated map'), 'the front map card');
  const old = it.fake.button('Keep the updated map');
  assert.deepEqual(it.fake.buttons().filter((b) => b.data.startsWith('a:')).map((b) => b.text), ['Keep the updated map', 'Open route browser']);
  const rich = it.fake.sent('sendRichMessage')[0];
  assert.ok(Object.values(rich.files).some((file) => file.bytes.readUInt32BE(16) === 1080), 'Index is drawn at 360 CSS px and 3×');
  assert.deepEqual(app.requests('inf:cards:picture').map((row) => row.args), [[pictureFilename]]);
  assert.ok(Object.values(rich.files).some(({ bytes }) => {
    const { data } = PNG.sync.read(bytes);
    for (let p = 0; p < data.length; p += 4) {
      if (data[p] === 26 && data[p + 1] === 117 && data[p + 2] === 186) return true;
    }
    return false;
  }), 'the blue route from the owner picture is present in the rendered card');
  await tapWhen(it, 'Open route browser');
  await it.fake.until(() => it.fake.sent('answerCallbackQuery').some((row) => row.params.text?.includes('Infinitary’s window')), 'native-only notice');
  assert.deepEqual(app.requests('inf:cards:act'), []);
  for (const [i, file] of Object.values(rich.files).entries()) proof(`index-card-${i}.png`, file.bytes);
  proof('index-card-chat.json', JSON.stringify(inspectChat(it), null, 2));

  await tapWhen(it, 'Keep the updated map');
  await it.fake.until(() => it.fake.texts().some((line) => line.includes('“What should the printout show?” is required')), 'the required field reminder');
  assert.equal(app.requests('inf:cards:act').length, 0);
  await tapWhen(it, 'Change');
  await tapWhen(it, '☑ A · Evening');
  await tapWhen(it, 'Keep the updated map');
  await it.fake.until(() => it.fake.texts().some((line) => line.includes('Which runs should be printed?\n→ nothing chosen')), 'explicitly cleared optional default');
  await tapWhen(it, 'Change');
  it.fake.send(OWNER, { text: 'Does the printout still show the evening run?' }, old.messageId);
  await it.fake.until(() => app.requests('inf:cards:reply').length, 'the reply at the owner command');
  assert.deepEqual(app.requests('inf:cards:reply')[0].args, [initial.id, { text: 'Does the printout still show the evening run?' }]);
  app.state.threads[initial.id] = [
    { id: 11, cardId: initial.id, who: 'crewmate', text: 'I revised the printout choices.', at: 1798391980605,
      revision: { lifecycleId: initial.lifecycleId, offerId: editedOffer, previousOfferId: initial.offerId, released: true, targets: [{ id: 1, label: 'Print choices', region: 'buttons' }], removed: 0 } },
    { id: 12, cardId: initial.id, who: 'crewmate', text: 'Yes, the evening run stays on the printout.', at: 1798391980606 },
  ];
  app.save();
  await it.fake.until(() => it.fake.texts().some((line) => line.includes('the evening run stays')), 'the author reply in Telegram');
  assert.equal(inspectChat(it).find((row) => row.text?.includes('the evening run stays'))?.reply, old.messageId);

  app.state.cards[0] = { ...app.state.cards[0], offerId: editedOffer, actions: [{ id: 'scope-recheck', label: 'Double-check print coverage', variant: 'secondary', confirmDiscard: true, default: true, effect: { kind: 'new-map-check' } }] };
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
  proof('card-lifecycle.json', JSON.stringify({ requests: app.requests(), chat: inspectChat(it), notices: it.fake.sent('answerCallbackQuery').flatMap((call) => call.params.text ? [call.params.text] : []) }, null, 2));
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
  app.state.cards[0].place = 'aside';
  app.save();
  await it.fake.until(() => !it.fake.buttons().length, 'the aside card is no longer actionable');
  it.fake.send(OWNER, { text: 'Keep the current routes until the next dispatch.' });
  await it.fake.until(() => app.requests('inf:converse').length, 'an order was handled while the card was aside');
  assert.deepEqual(app.requests('inf:cards:past'), []);
  app.state.threads[initial.id] = [{ id: 21, cardId: initial.id, who: 'crewmate', text: 'I placed the final printout in the dispatch folder.', at: 1798391980607 }];
  app.state.cards[0].place = 'ended';
  app.save();
  assert.equal(it.fake.buttons().length, 0);
  await it.fake.until(() => it.fake.texts().some((line) => line.endsWith('I placed the final printout in the dispatch folder.')), 'the author reply on the ended card');
  assert.equal(inspectChat(it).find((row) => row.text?.includes('final printout'))?.reply, button.messageId);
  // The approved plan's closing rule: "Buttons disappear when the card is answered elsewhere, and the message says where and when."
  const closed = JSON.stringify(inspectChat(it).find((row) => row.id === button.messageId)?.rich);
  assert.match(closed, /Answered in Infinitary: Keep the updated map\. · 12\/2[678]\/2026, \d/);
  assert.doesNotMatch(closed, /no longer in front of you/);
  assert.ok(!it.fake.sent('sendMessage').some((call) => call.params.text?.includes('Answered in Infinitary')), 'the ending is not a second message');
  assert.deepEqual(app.requests('inf:cards:act'), []);
  proof('isolation-and-closure.json', JSON.stringify({ mcp: (await client.listTools()).tools.map((tool) => tool.name), hookRead: hook.card(id) ?? null, chat: inspectChat(it) }, null, 2));
});

// The approved Index look: a question is drawn once, as its own block, with the author's figures kept beside it.
test('a question leaves no empty frame behind, and what it held stays in order', async () => {
  const nothing = { async read(): Promise<never> { throw new Error('This card has no pictures.'); } };
  const spec = await presentation(nothing, { ...initial, body: '<p>Pick the print run.</p><div><fieldset><legend>Which map?</legend><figure>Evening map</figure>'
    + '<input id="e" type="radio" name="map" value="evening"><label for="e">Evening</label>'
    + '<label for="n">Notes for the driver</label><textarea id="n" name="notes"></textarea></fieldset></div>' }, tmpdir());
  assert.equal(spec.body, '<p>Pick the print run.</p><div><figure>Evening map</figure><nd-question name="map"></nd-question><nd-question name="notes"></nd-question></div>');
  assert.deepEqual(spec.questions?.map((q) => [q.name, q.label]), [['map', 'Which map?'], ['notes', 'Notes for the driver']]);
});

test('a card shown as ordinary messages keeps one closing reply, which ends up saying where and when', async (t) => {
  const app = replay(t);
  const it = await use(t, app, 'text');
  await it.fake.until(() => it.fake.buttons().length, 'the map card as text');
  const shown = Math.min(...inspectChat(it).filter((row) => row.text?.includes(initial.title)).map((row) => row.id));
  app.state.cards[0].place = 'aside';
  app.save();
  await it.fake.until(() => it.fake.texts().some((line) => line.includes('no longer in front of you')), 'the immediate closing reply');
  app.state.cards[0].place = 'ended';
  app.save();
  await it.fake.until(() => it.fake.texts().some((line) => /Answered in Infinitary: Keep the updated map\. · 12\/2[678]\/2026, \d/.test(line)), 'the ending');
  const closings = inspectChat(it).filter((row) => /no longer in front of you|Answered in Infinitary/.test(row.text ?? ''));
  assert.deepEqual(closings.map((row) => row.reply), [shown]);
  assert.match(closings[0].text, /Answered in Infinitary/);
  proof('closing-as-text.json', JSON.stringify(inspectChat(it), null, 2));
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
  app.state.cards[0].files = [offered, { ...offered, id: 'large-route-package', name: 'Route survey archive.zip', bytes: CLOUD_SEND_LIMIT + 1024 * 1024 }];
  app.save();
  const it = await use(t, app);
  await it.fake.until(() => it.fake.sent('sendDocument').length === 1, 'the checked route file');
  await it.fake.until(() => it.fake.texts().some((line) => line.includes('Route survey archive.zip is 51.0 MB')), 'oversized file refusal before download');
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

test('a file refused by cloud preflight becomes readable after switching the same owner to the local Bot API', async (t) => {
  const app = replay(t);
  const cloud = await FakeTelegram.start();
  const local = await FakeTelegram.start();
  const home = new Home(mkdtempSync(join(tmpdir(), 'nudgedeck-local-bridge-')));
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  app.after(async () => {
    await service?.close();
    await cloud.stop();
    await local.stop();
    rmSync(home.dir, { recursive: true, force: true });
  });
  const binary = join(home.dir, 'telegram-bot-api');
  writeFileSync(binary, `#!${process.execPath}\n${readFileSync(new URL('./fixtures/local-bot-api.mjs', import.meta.url), 'utf8')}`, { mode: 0o700 });
  writeFileSync(join(home.dir, 'local-peer'), local.url);
  home.saveConfig({ apiBase: cloud.url, port: 0, localApiBinary: binary, localApi: false });
  home.saveToken(TOKEN);
  home.saveLocalCredentials('1234567', randomBytes(16).toString('hex'));
  const truncated = routePdf(128);
  writeFileSync(join(app.dir, 'route-file.pdf'), truncated);
  const offered = { id: 'route-survey-archive', name: 'Route survey archive.pdf', bytes: CLOUD_SEND_LIMIT + 1024 * 1024, sha256: hash(truncated) };
  app.state.cards[0].files = [offered];
  app.save();
  const options = { renderer: plainRenderer, pollSeconds: 1, extensions: [app.extension] };
  service = await startService(home, options);
  const { code } = startPairing(service.core.ctx.store, Date.now());
  cloud.send(OWNER, { text: `/start ${code}` });
  await cloud.until(() => cloud.texts().some((line) => line.includes('You are now the owner')), 'the cloud pairing welcome');
  await service.close();
  service = await startService(home, options);
  await cloud.until(() => cloud.texts().some((line) => /Telegram accepts up to 50\.0 MB/.test(line)), 'cloud preflight refused the declared size');
  assert.deepEqual(app.requests('inf:cards:file'), []);
  await service.close();
  service = undefined;

  home.saveConfig({ localApi: true });
  service = await startService(home, options);
  await local.until(() => local.texts().some((line) => line.includes('did not match the card’s file description')), 'local mode checked the file but refused its truncated bytes');
  assert.deepEqual(app.requests('inf:cards:file').map(({ args }) => args), [[initial.id, offered.id, 0]]);
  assert.deepEqual(local.sent('sendDocument'), []);
  proof('active-file-limit.json', JSON.stringify({ cloud: cloud.texts().find((line) => /Telegram accepts/.test(line)), local: local.texts().find((line) => /file description/.test(line)), reads: app.requests('inf:cards:file') }, null, 2));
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
  const browser = installedBrowsers()[0];
  assert.ok(browser, 'the project checks require a Chromium-family browser');
  const used = join(app.dir, 'configured-browser-used');
  const wrapper = join(app.dir, 'configured-browser');
  const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  writeFileSync(wrapper, `#!/bin/sh\ntouch ${quote(used)}\nexec ${quote(browser)} "$@"\n`, { mode: 0o700 });
  const configured = new Home(join(app.dir, 'config-home'));
  configured.saveConfig({ browserPath: wrapper, theme: 'dark' });
  const config = join(configured.dir, 'config.json');
  const before = readFileSync(config);
  chmodSync(configured.dir, 0o750);
  const report = installed ? JSON.parse((await promisify(execFile)(process.execPath, [installed, 'check-infinitary'], {
    env: { ...process.env, PATH: `${app.dir}:${process.env.PATH}`, NUDGEDECK_HOME: configured.dir },
  })).stdout) : await diagnose(app.dir, app.exe, configured.dir);
  assert.ok(existsSync(used), 'the diagnostic used the configured browser');
  assert.deepEqual(readFileSync(config), before);
  assert.equal(statSync(configured.dir).mode & 0o777, 0o750);
  assert.deepEqual(report, { format: 1, launch: 'found', command: 'reachable', frontCards: 1, drawing: 'passed', file: 'verified' });
  assert.deepEqual(app.requests().map((row) => row.channel), ['inf:cards:file']);
  proof('read-only-diagnostic.json', JSON.stringify(report, null, 2));
});

test('setup grants the shown owner, pairing leaves queued work alone, and opt-out stops the queued relay', async (t) => {
  const app = replay(t);
  const fake = await FakeTelegram.start();
  const home = new Home(mkdtempSync(join(tmpdir(), 'nudgedeck-grant-')));
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  const children: ReturnType<typeof spawn>[] = [];
  const exits: Promise<unknown>[] = [];
  app.after(async () => {
    for (const child of children) child.kill();
    await Promise.all(exits);
    await service?.close();
    await fake.stop();
    rmSync(home.dir, { recursive: true, force: true });
  });
  home.saveConfig({ apiBase: fake.url, port: 0 });
  const cli = (verb: string) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', 'src/cli/main.ts', verb], {
      env: { ...process.env, NUDGEDECK_HOME: home.dir, PATH: `${app.dir}:${process.env.PATH}` },
    });
    children.push(child);
    let screen = '';
    child.stdout.on('data', (data) => screen += data);
    child.stderr.on('data', (data) => screen += data);
    const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
    exits.push(exited);
    const show = async (pattern: RegExp) => {
      await fake.until(() => pattern.test(screen), pattern.source);
      return screen.match(pattern)!;
    };
    return { child, show, exited, screen: () => screen };
  };
  const setup = cli('setup');
  await setup.show(/Bot token:/);
  setup.child.stdin.write(`${TOKEN}\n`);
  const [, code] = await setup.show(/\n {4}([A-Z0-9]{4}-[A-Z0-9]{4})\n/);
  fake.send(OWNER, { text: `/start ${code}` });
  await setup.show(/light or dark\?/);
  setup.child.stdin.write('dark\n');
  await answerSetup(fake, setup.screen, (text) => setup.child.stdin.write(text), [['Connect your Infinitary cards', 'y\n']]);
  assert.equal(await setup.exited, 0);
  assert.match(setup.screen(), /Connect your Infinitary cards[^\n]*Sam, this Telegram owner\?/);
  const settings = join(home.dir, 'infinitary.json');
  const granted = new Store(home.database);
  const session = generation(granted);
  granted.close();
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), { enabled: true, command: app.exe, ownerSession: session });
  proof('setup-enabled.txt', setup.screen().replaceAll(TOKEN, '[test token removed]').replaceAll(code, '[pairing code removed]'));

  const options = { renderer: plainRenderer, pollSeconds: 1 };
  service = await startService(home, options);
  await fake.until(() => fake.buttons().some((button) => button.text === 'Keep the updated map'), 'the configured bridge mirrors its first card');
  const appHost = service.core.host('infinitary', session);
  fake.fail('sendRichMessage', 400, 'Rich messages are not available.');
  const fallback = appHost.ask({ origin: { tool: 'Infinitary' }, title: 'Review the dispatch handout', body: '<p>Print one copy.</p>', actions: [{ id: 'keep', label: 'Keep handout' }] });
  await fake.until(() => fake.buttons().some((button) => button.text === 'Keep handout'), 'the ordinary-message fallback');
  assert.ok(fake.sent('sendPhoto').length, 'the fallback arrived as ordinary messages');
  const context = service.core.ctx;
  await service.close();
  service = undefined;

  const words = 'The archived route has not been dispatched.';
  const staged = join(home.outgoing, 'saved-route');
  mkdirSync(staged);
  const bytes = routePdf(128);
  const document = { path: join(staged, 'Route handout.pdf'), name: 'Route handout.pdf', size: bytes.length, sha256: hash(bytes) };
  writeFileSync(document.path, bytes);
  const local = join(home.received, 'Driver notes.pdf');
  writeFileSync(local, bytes);
  const fileId = fake.stored(bytes);
  const addJob = (db: Store, kind: string, payload: object) => db.run(
    "INSERT INTO jobs(lane,kind,payload,status,ahead) VALUES(?,?,?,'pending',0)",
    kind === 'download' ? 'downloads' : 'chat', kind, JSON.stringify({ ...payload, ownerSource: 'infinitary', ownerSession: session }),
  );
  const db = new Store(home.database);
  const closeReason = 'The author’s internal handout reason';
  try {
    closeCard({ ...context, store: db }, fallback.id, closeReason);
    addJob(db, 'text', { text: words, origin: { tool: 'Infinitary' } });
    addJob(db, 'files', { files: [document], caption: 'Route handout', origin: { tool: 'Infinitary' } });
    addJob(db, 'download', { stamp: 'driver-packet', files: [{ fileId, name: 'Driver notes.pdf', size: bytes.length, message: 100 }], refused: [], target: { kind: 'message', source: 'infinitary', text: 'Keep these route notes.', to: 100 } });
    db.run('INSERT INTO events(source,payload) VALUES(?,?)', 'infinitary', JSON.stringify({ kind: 'message', text: 'Keep the earlier route notes.', files: [] }));
  } finally { db.close(); }

  const pairing = cli('move-owner');
  await pairing.show(/\n {4}([A-Z0-9]{4}-[A-Z0-9]{4})\n/);
  const deferred = new Store(home.database);
  try {
    fake.send(OWNER, { text: '/help' });
    await fake.until(() => deferred.get('SELECT 1 FROM pairing_updates'), 'owner command saved by the pairing listener');
  } finally { deferred.close(); }
  pairing.child.kill();
  await pairing.exited;
  const preserved = new Store(home.database);
  try {
    assert.equal(preserved.get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE json_extract(payload,'$.ownerSource')='infinitary'")?.n, 4);
    assert.ok(preserved.get("SELECT 1 FROM events WHERE source='infinitary'"));
    assert.ok(preserved.get("SELECT 1 FROM cards WHERE source='infinitary' AND status='open'"));
  } finally { preserved.close(); }

  writeFileSync(settings, JSON.stringify({ enabled: false }));
  fake.calls.length = 0;
  service = await startService(home, options);
  await fake.until(() => fake.texts().some((line) => line.endsWith('This connection is no longer enabled.')) || !fake.buttons().length, 'the disabled bridge closes its card');
  const tool = service.core.host('claude-code');
  tool.tell({ tool: 'Claude Code' }, 'The core still sends the updated route.');
  await fake.until(() => fake.texts().some((line) => line.endsWith('The core still sends the updated route.')), 'the unrelated chat job');
  await fake.until(() => fake.sent('sendMessage').some((call) => call.params.text?.startsWith('NudgeDeck brings questions')), 'the same owner’s update was replayed after abandoned pairing');
  assert.ok(!fake.texts().some((line) => line.includes(closeReason)));
  assert.ok(!fake.buttons().some((button) => button.text === 'Keep handout'));
  assert.deepEqual(fake.sent('sendDocument'), []);
  assert.deepEqual(fake.sent('getFile'), []);
  assert.ok(!fake.texts().includes(words));
  assert.deepEqual(app.requests('inf:converse'), []);
  assert.deepEqual(readFileSync(local), bytes);
  assert.equal(service.core.ctx.store.get("SELECT 1 FROM events WHERE source='infinitary'"), undefined);
  assert.equal(service.core.ctx.store.get("SELECT 1 FROM jobs WHERE json_extract(payload,'$.ownerSource')='infinitary'"), undefined);
  proof('revoked-queue.json', JSON.stringify({ chat: [...fake.texts()], downloads: fake.sent('getFile').length, documents: fake.sent('sendDocument').length, localDigest: hash(readFileSync(local)) }, null, 2));
});

test('a changed Telegram owner cannot inherit setup consent or launch a prepared command', async (t) => {
  const app = replay(t);
  const home = new Home(join(app.dir, 'setup-home'));
  const db = new Store(home.database);
  app.after(() => db.close());
  db.setMeta('owner', JSON.stringify({ userId: OWNER.id, chatId: OWNER.id, name: OWNER.first_name }));
  db.setMeta('generation', '1');
  const previous = process.env.PATH;
  process.env.PATH = `${app.dir}:${previous}`;
  const output: string[] = [];
  try {
    await offerInfinitary({ say: (line) => output.push(line), async yes() { handOver(db); return true; } }, home);
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
  assert.ok(output.some((line) => line.includes('The Telegram owner changed.')));
  assert.equal(existsSync(join(home.dir, 'infinitary.json')), false);
  const session = generation(db);
  let wasPrepared = false;
  let inTransaction = false;
  const launcher = ownerCommand(app.exe, app.dir, undefined, { atomic: (run) => db.tx(() => {
    inTransaction = true;
    try { return run(); } finally { inTransaction = false; }
  }), current: () => {
    assert.ok(inTransaction, 'authorization runs under the revocation transaction');
    wasPrepared = readdirSync(app.dir).some((part) => part.startsWith('request-') && existsSync(join(app.dir, part, 'args.json')));
    handOver(db);
    return generation(db) === session;
  } });
  await assert.rejects(launcher.send('inf:converse', [{ text: 'Send the old owner’s route.' }]), /grant changed/);
  assert.ok(wasPrepared, 'the grant is checked after writing the owner request');
  assert.deepEqual(app.requests('inf:converse'), []);
});

test('a note’s Got it stays in Infinitary, even if the Telegram offer is stale', async (t) => {
  const app = replay(t);
  const card = app.state.cards[0];
  Object.assign(card, {
    body: '<p>The route printout is ready.</p>',
    actions: [], noteDone: { label: 'Got it', restWords: 'Acknowledged', closesTask: false },
  });
  app.save();
  const it = await use(t, app);
  await it.fake.until(() => it.fake.buttons().some((button) => button.text === 'Got it'), 'the note is visible');
  it.fake.tap('Got it');
  const desktopNotice = () => it.fake.sent('answerCallbackQuery').filter((call) => call.params.text?.includes('Infinitary’s window'));
  await it.fake.until(() => desktopNotice().length, 'the note directs the owner to the window');
  const old = it.fake.button('Got it');
  card.offerId = editedOffer;
  card.body = '<p>The printout moved to the new dispatch folder.</p>';
  app.save();
  it.fake.press(old.data, old.messageId);
  await it.fake.until(() => it.fake.sent('answerCallbackQuery').length === 2, 'the old note button was handled');
  assert.deepEqual(app.requests('inf:cards:note-done'), []);
  assert.deepEqual(app.requests('inf:cards:act'), []);
  assert.ok(it.fake.sent('answerCallbackQuery').every((call) => /Infinitary’s window|out of date/.test(call.params.text ?? '')));
  proof('note-completion.json', JSON.stringify({ notices: it.fake.sent('answerCallbackQuery').map((call) => call.params.text), noteWrites: app.requests('inf:cards:note-done').length }, null, 2));
});

test('an offer moved aside during its picture read never reaches Telegram', async (t) => {
  const app = replay(t);
  addRoutePicture(app);
  app.state.pause = 'inf:cards:picture';
  app.save();
  const it = await use(t, app);
  await it.fake.until(() => app.requests('inf:cards:picture').length, 'the card picture read paused');
  app.state.cards[0].place = 'aside';
  app.state.pause = '';
  app.save();
  writeFileSync(join(app.dir, 'release-media'), 'ready');
  it.fake.send(OWNER, { text: 'Keep the earlier route on the board.' });
  await it.fake.until(() => app.requests('inf:converse').length, 'work after the paused picture');
  assert.deepEqual(it.fake.sent('sendRichMessage'), []);
  assert.deepEqual(it.fake.buttons(), []);
});

test('a staged preview does not submit and its card remains open for Infinitary', async (t) => {
  const app = replay(t);
  app.state.cards[0].body = '<p>Choose the route overlay in the preview.</p><input type="range" id="opacity"><script>const { stage } = inf; stage("opacity", 75)</script>';
  app.save();
  const it = await use(t, app);
  await tapWhen(it, 'Keep the updated map');
  await it.fake.until(() => it.fake.sent('answerCallbackQuery').some((call) => call.params.text?.includes('Infinitary’s window')), 'the desktop-only preview notice');
  assert.deepEqual(app.requests('inf:cards:act'), []);
  assert.ok(it.fake.buttons().some((button) => button.text === 'Keep the updated map'));
  proof('staged-preview.json', JSON.stringify({ notices: it.fake.sent('answerCallbackQuery').map((call) => call.params.text), ownerActions: app.requests('inf:cards:act').length }, null, 2));
});

test('an additional checkbox keeps the default until it is explicitly unticked', async (t) => {
  const app = replay(t);
  const card = app.state.cards[0];
  card.body = '<fieldset><legend>Which runs should be printed?</legend><label><input type="checkbox" name="run" value="evening" data-inf-recommended>Evening</label><label><input type="checkbox" name="run" value="morning">Morning</label></fieldset>';
  app.save();
  const it = await use(t, app);
  await tapWhen(it, '☐ B · Morning');
  await tapWhen(it, 'Keep the updated map');
  await tapWhen(it, 'Send: Keep the updated map');
  await it.fake.until(() => app.requests('inf:cards:act').length === 1 && !it.fake.buttons().length, 'the first choice was sent');
  assert.deepEqual(app.requests('inf:cards:act')[0].args[3].answers, [{ name: 'run', values: ['evening', 'morning'], labels: ['Evening', 'Morning'], changed: true }]);
  card.place = 'on_stack';
  card.offerId = editedOffer;
  app.save();
  await tapWhen(it, '☑ A · Evening');
  await tapWhen(it, 'Keep the updated map');
  await tapWhen(it, 'Send: Keep the updated map');
  await it.fake.until(() => app.requests('inf:cards:act').length === 2, 'the cleared choice was sent');
  assert.deepEqual(app.requests('inf:cards:act')[1].args[3].answers, [{ name: 'run', values: [], changed: true }]);
});

test('a queued attachment is not sent after the mirrored offer closes', async (t) => {
  const app = replay(t);
  const it = await use(t, app);
  await it.fake.until(() => it.fake.buttons().some((button) => button.text === 'Keep the updated map'), 'the original card');
  const unhold = it.fake.hold('sendMessage');
  try {
    it.service.core.host('dispatch').tell({ tool: 'Dispatch' }, 'Check the dispatch copies before departure.');
    await it.fake.until(() => it.fake.sent('sendMessage').some((call) => call.params.text?.endsWith('before departure.')), 'the chat outbox is held');

    const bytes = routePdf(128);
    writeFileSync(join(app.dir, 'route-file.pdf'), bytes);
    app.state.cards[0].files = [{ id: 'dispatch-copy', name: 'Dispatch copy.pdf', bytes: bytes.length, sha256: hash(bytes) }];
    app.save();
    const db = it.service.core.ctx.store;
    await it.fake.until(() => db.get("SELECT 1 FROM jobs WHERE kind='files' AND status='pending'"), 'the attachment is queued behind the held message');
    app.state.cards[0].place = 'ended';
    app.save();
    await it.fake.until(() => db.get("SELECT 1 FROM cards WHERE source='infinitary' AND status='closed'"), 'the bridge saw the closure');
  } finally { unhold(); }
  const db = it.service.core.ctx.store;
  await it.fake.until(() => !db.get("SELECT 1 FROM jobs WHERE kind='files'"), 'the closed card’s attachment left the outbox');
  assert.deepEqual(it.fake.sent('sendDocument'), []);
});

for (const mode of ['rich', 'ordinary picture'] as const) {
  test(`closure during ${mode} upload preparation fences the picture before history returns`, async (t) => {
    const app = replay(t);
    app.state.cards[0].place = 'aside';
    app.save();
    const it = await use(t, app);
    if (mode === 'ordinary picture') it.fake.fail('sendRichMessage', 400, 'Rich messages are not available.');

    const open = fs.openAsBlob;
    let paused = false;
    let release!: () => void;
    const released = new Promise<void>((resolve) => release = resolve);
    let openings = 0;
    const mock = t.mock.method(fs, 'openAsBlob', async (...args: Parameters<typeof open>) => {
      const blob = await open(...args);
      if (++openings === (mode === 'rich' ? 1 : 2)) {
        paused = true;
        await released;
      }
      return blob;
    });
    syncBuiltinESMExports();
    const final = 'I left the route map with the evening dispatcher.';
    const db = it.service.core.ctx.store;
    try {
      app.state.cards[0].place = 'on_stack';
      app.save();
      await it.fake.until(() => paused, 'the drawing’s file-backed Blob is ready but the upload has not started');
      app.state.threads[initial.id] = [{ id: 37, who: 'crewmate', text: final, at: 1798391980607 }];
      app.state.cards[0].place = 'ended';
      app.state.pause = 'inf:cards:past';
      app.save();
      await it.fake.until(() => app.requests('inf:cards:past').length, 'the owner history lookup is paused');
      release();
      await it.fake.until(() => !db.get("SELECT 1 FROM jobs WHERE kind='card'"), 'the outbox settled while history was still paused');
      assert.equal(it.fake.sent('sendRichMessage').length, mode === 'rich' ? 0 : 1);
      assert.deepEqual(it.fake.sent('sendPhoto'), []);
    } finally {
      release();
      mock.mock.restore();
      syncBuiltinESMExports();
      writeFileSync(join(app.dir, 'release-media'), 'ready');
    }
    it.fake.send(OWNER, { text: 'Use the current dispatch map.' });
    await it.fake.until(() => app.requests('inf:converse').length, 'the bridge handled an order after the paused closure');
    await it.fake.until(() => !db.get("SELECT 1 FROM jobs WHERE kind IN ('card','text','note')"), 'the cancelled outbox settled');
    assert.equal(it.fake.sent('sendRichMessage').length, mode === 'rich' ? 0 : 1);
    assert.deepEqual(it.fake.sent('sendPhoto'), []);
    assert.ok(!it.fake.sent('sendMessage').some((call) => call.params.text?.includes(final) || call.params.text?.includes('Answered in Infinitary')));
    assert.deepEqual(it.fake.buttons(), []);
    proof(mode === 'rich' ? 'withdrawn-rich.json' : 'withdrawn-fallback.json', JSON.stringify({
      mirror: db.get("SELECT status FROM cards WHERE source='infinitary'"),
      botCalls: it.fake.calls.map((call) => call.method), chat: inspectChat(it),
    }, null, 2));
  });
}

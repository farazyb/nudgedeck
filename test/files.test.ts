/* Intent: files of any type travel both ways unchanged under their real names, limits are said, and nothing is dropped silently. */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, test } from 'node:test';
import { OWNER } from './fake-telegram.ts';
import { world } from './helpers.ts';

const folder = mkdtempSync(join(tmpdir(), 'nudgedeck-files-'));
after(() => rmSync(folder, { recursive: true, force: true }));

test('files a tool sends arrive byte for byte as documents under their own names', async () => {
  const it = await world();
  after(() => it.close());
  const apk = join(folder, 'recipe-box 2.1.apk');
  const notes = join(folder, 'notes.txt');
  const bytes = randomBytes(300_000);
  writeFileSync(apk, bytes);
  writeFileSync(notes, 'What changed');
  const out = await it.call(await it.client(), 'send_file', { paths: [apk, notes], caption: 'Test build', project: 'recipe-box' });

  assert.equal(out.files[0].sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(out.delivery, 'delivered');
  const group = it.fake.sent('sendMediaGroup')[0];
  assert.deepEqual(Object.values(group.files).map((f) => f.name), ['recipe-box 2.1.apk', 'notes.txt']);
  assert.ok(group.files.f0.bytes.equals(bytes));
  assert.deepEqual(group.params.media.map((m: any) => [m.type, m.disable_content_type_detection, m.caption]), [
    ['document', true, 'recipe-box · claude-code'],
    ['document', true, 'recipe-box · claude-code\nTest build'],
  ]);
});

test('a file too large, or NudgeDeck’s own, is not sent and the owner is told why', async () => {
  const it = await world();
  after(() => it.close());
  const large = join(folder, 'video.mp4');
  writeFileSync(large, '');
  truncateSync(large, 50 * 1024 * 1024 + 1);
  const out = await it.call(await it.client(), 'send_file', { paths: [large, join(it.home.dir, 'token')], project: 'recipe-box' });

  assert.deepEqual(out.files, []);
  assert.equal(out.delivery, 'failed');
  assert.equal(out.refused.length, 2);
  await it.fake.until(() => it.fake.texts().length === 2, 'the two notes');
  assert.ok(it.fake.texts()[0].includes(`video.mp4 was not sent: it is 50.0 MB and a Telegram bot can send up to 50 MB. It is on the computer running NudgeDeck, at ${large}`));
  assert.match(it.fake.texts()[1], /token was not sent: NudgeDeck does not send its own private files/);
  assert.equal(it.fake.sent('sendDocument').length, 0);
});

test('files and places sent as a reply to a question reach its asker unchanged', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', { title: 'Which photo?', project: 'recipe-box', wait_seconds: 0 });
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  const card = it.fake.button('Review and send').messageId;
  const first = randomBytes(1000);
  const second = randomBytes(2000);
  const album = (bytes: Buffer, name: string, caption?: string) => ({
    media_group_id: 'album-1',
    document: { file_id: it.fake.stored(bytes), file_name: name, file_size: bytes.length },
    ...(caption ? { caption } : {}),
  });
  it.fake.send(OWNER, album(first, 'soup.heic', 'these two'), card);
  it.fake.send(OWNER, album(second, '../../.env'), card);

  const heard = await it.call(agent, 'collect', { question_id: asked.question_id, wait_seconds: 20 });
  assert.equal(heard.replies.length, 1);
  assert.equal(heard.replies[0].text, 'these two');
  // Each file keeps the name it was sent under, a leading dot included, and its own words.
  assert.deepEqual(heard.replies[0].files.map((f: any) => [f.name, basename(f.path), f.caption]), [
    ['soup.heic', 'soup.heic', 'these two'],
    ['.env', '.env', undefined],
  ]);
  assert.ok(heard.replies[0].files.every((f: any) => f.path.startsWith(join(it.home.dir, 'received'))));
  assert.ok(readFileSync(heard.replies[0].files[0].path).equals(first));
  assert.ok(readFileSync(heard.replies[0].files[1].path).equals(second));

  it.fake.send(OWNER, { location: { latitude: 52.37, longitude: 4.9 } }, card);
  await it.fake.until(() => it.fake.texts().filter((t) => t.startsWith('Kept for')).length === 2, 'the location to be kept');
  const later = await it.call(agent, 'collect', { question_id: asked.question_id, wait_seconds: 0 });
  assert.equal(later.replies[1].text, 'Location: 52.37, 4.9 (https://maps.google.com/?q=52.37,4.9)');
});

test('more files than one Telegram group holds all arrive, ten to a group', async () => {
  const it = await world();
  after(() => it.close());
  const names = Array.from({ length: 11 }, (_, i) => `part-${i + 1}.bin`);
  for (const name of names) writeFileSync(join(folder, name), name);
  const out = await it.call(await it.client(), 'send_file', { paths: names.map((n) => join(folder, n)), project: 'recipe-box' });

  assert.equal(out.delivery, 'delivered');
  assert.deepEqual(Object.values(it.fake.sent('sendMediaGroup')[0].files).map((f) => f.name), names.slice(0, 10));
  assert.equal(it.fake.sent('sendDocument')[0].files.document.name, 'part-11.bin');
});

/* Intent, from the review: a card's picture is checked before it is read, and the card keeps the bytes it was asked with. */
test('a changed picture makes a new question, and one that cannot be kept makes none', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  const shot = join(folder, 'shot.png');
  writeFileSync(shot, 'first version');
  const ask = (path: string) => it.call(agent, 'ask', { title: 'Ship this screen?', project: 'recipe-box', pictures: [{ path }], wait_seconds: 0 });
  const first = await ask(shot);
  assert.equal((await ask(shot)).question_id, first.question_id);
  writeFileSync(shot, 'second version');
  const second = await ask(shot);
  assert.notEqual(second.question_id, first.question_id);
  const kept = (id: number) => readFileSync(it.service.core.host('mcp').card(id)!.spec.pictures![0].path, 'utf8');
  assert.deepEqual([kept(first.question_id), kept(second.question_id)], ['first version', 'second version']);

  const device = join(folder, 'device.png');
  symlinkSync('/dev/zero', device);
  const large = join(folder, 'large.png');
  writeFileSync(large, '');
  truncateSync(large, 10 * 1024 * 1024 + 1);
  await assert.rejects(ask(device), /it is not a file/);
  await assert.rejects(ask(large), /the limit is 10 MB/);
  assert.equal(it.service.core.ctx.store.get<{ n: number }>('SELECT count(*) AS n FROM cards')!.n, 2);
});

test('a file over Telegram’s download limit is refused with its size', async () => {
  const it = await world();
  after(() => it.close());
  it.fake.send(OWNER, { document: { file_id: 'too-big', file_name: 'backup.zip', file_size: 25 * 1024 * 1024 } });
  await it.fake.until(() => it.fake.texts().length, 'the answer');
  assert.match(it.fake.texts()[0], /backup\.zip is 25\.0 MB\. A Telegram bot can receive up to 20 MB/);
  assert.equal(it.fake.sent('getFile').length, 0);
});

test('a message nothing can take is answered honestly', async () => {
  const it = await world();
  after(() => it.close());
  it.fake.send(OWNER, { text: 'please fix the login page' });
  await it.fake.until(() => it.fake.texts().length, 'the reply');
  assert.match(it.fake.texts()[0], /^No connected tool takes new messages, so this was not passed on\./);
});

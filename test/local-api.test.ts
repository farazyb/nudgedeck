import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { startService, type Service } from '../src/cli/service.ts';
import { Home } from '../src/core/config.ts';
import type { OwnerEvent } from '../src/core/extension.ts';
import { startPairing } from '../src/core/owner.ts';
import { FakeTelegram, OWNER, TOKEN } from './fake-telegram.ts';
import { plainRenderer } from './helpers.ts';

async function station(t: TestContext) {
  const cloud = await FakeTelegram.start();
  const local = await FakeTelegram.start();
  const dir = mkdtempSync(join(tmpdir(), 'nudgedeck-local-'));
  const home = new Home(join(dir, 'home'));
  const binary = join(dir, 'telegram-bot-api');
  writeFileSync(binary, `#!${process.execPath}\n${readFileSync(new URL('./fixtures/local-bot-api.mjs', import.meta.url), 'utf8')}`, { mode: 0o700 });
  writeFileSync(join(home.dir, 'local-peer'), local.url);
  home.saveConfig({ apiBase: cloud.url, port: 0, localApiBinary: binary, localApi: true });
  home.saveToken(TOKEN);
  home.saveLocalCredentials('1234567', randomBytes(16).toString('hex'));
  const logs: string[] = [];
  let service: Service | undefined;
  async function stop() {
    await service?.close();
    service = undefined;
  }
  t.after(async () => {
    await stop();
    await local.stop();
    await cloud.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  function entries(): { method: string; host?: string; name?: string; hash?: string; size?: number }[] {
    const path = join(home.dir, 'local-requests');
    return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
  }
  return {
    dir, home, cloud, local, logs, entries, stop,
    async start(events: OwnerEvent[] = []) {
      service = await startService(home, {
        pollSeconds: 1, renderer: plainRenderer, log: (line) => logs.push(line),
        extensions: [{ name: 'desk', async start(host) { host.listen(async (event) => { events.push(event); }, { messages: true }); } }],
      });
      return service;
    },
    async pair(service: Service, api: FakeTelegram) {
      const { code } = startPairing(service.core.ctx.store, Date.now());
      api.send(OWNER, { text: `/start ${code}` });
      await api.until(() => api.texts().some((text) => text.includes('You are now the owner')), 'the welcome');
    },
  };
}

test('moving the bot logs out of the old endpoint, keeps the owner, and stops the local process with the service', async (t) => {
  const it = await station(t);
  const service = await it.start();
  await it.pair(service, it.local);
  assert.deepEqual(it.cloud.calls.map((call) => call.method), ['logOut']);
  assert.equal(it.entries().find((entry) => entry.method === 'start')?.host, '127.0.0.1');
  await it.stop();
  await it.start();
  assert.equal(it.cloud.sent('logOut').length, 1, 'restarting in local mode does not move the bot again');
  await it.stop();
  it.home.saveConfig({ localApi: false });
  await it.start();
  it.cloud.send(OWNER, { text: '/help' });
  await it.cloud.until(() => it.cloud.texts().some((text) => text.includes('NudgeDeck brings questions')), 'the same owner on the cloud endpoint');
  assert.deepEqual(it.entries().filter((entry) => ['start', 'getMe', 'logOut', 'stop'].includes(entry.method)).map((entry) => entry.method),
    ['start', 'getMe', 'stop', 'start', 'getMe', 'stop', 'start', 'logOut', 'stop']);
});

test('a server that cannot start leaves the bot in the cloud and explains the fallback', async (t) => {
  const it = await station(t);
  it.home.saveConfig({ localApi: false });
  await it.pair(await it.start(), it.cloud);
  await it.stop();
  it.home.saveConfig({ localApi: true, localApiBinary: join(it.dir, 'not-installed') });
  await it.start();
  await it.cloud.until(() => it.cloud.texts().some((text) => text.includes('using Telegram’s cloud limits')), 'the fallback notice in chat');
  assert.equal(it.cloud.sent('logOut').length, 0);
  assert.match(it.logs.join('\n'), /could not start.*using Telegram’s cloud limits/);
});

async function digest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

test('a disk image larger than either cloud limit travels unchanged under its real name and staging copies are cleaned', async (t) => {
  const it = await station(t);
  const events: OwnerEvent[] = [];
  const service = await it.start(events);
  await it.pair(service, it.local);
  const size = 51 * 1024 * 1024;
  const name = 'Recovery image #2.img';
  const original = join(it.dir, name);
  const docs = join(it.home.dir, 'telegram-server', 'files', 'documents');
  mkdirSync(docs);
  for (const path of [original, join(docs, 'incoming.img')]) {
    // Sparse images are common for backups; include real partition metadata bytes rather than an empty file.
    const sector = Buffer.alloc(512);
    sector.writeUInt8(0xee, 450);
    sector.writeUInt32LE(1, 454);
    sector.writeUInt32LE(size / 512 - 1, 458);
    sector.writeUInt16LE(0xaa55, 510);
    writeFileSync(path, sector);
    truncateSync(path, size);
  }
  const sha256 = await digest(original);
  const out = await service.core.host('desk').sendFiles({ tool: 'desk' }, [original]);
  assert.equal(out.sent[0].sha256, sha256);
  await it.local.until(() => readdirSync(it.home.outgoing).length === 0, 'removal of staged upload');
  assert.deepEqual(it.entries().find((entry) => entry.method === 'sendDocument'), { method: 'sendDocument', name, hash: sha256, size });

  it.local.send(OWNER, { document: { file_id: 'incoming', file_name: name, file_size: size } });
  await it.local.until(() => events.some((event) => event.kind === 'message'), 'the received disk image');
  const event = events.find((e) => e.kind === 'message')!;
  const file = event.files[0];
  assert.deepEqual([file.name, basename(file.path), file.size, file.sha256], [name, name, size, sha256]);
  assert.equal(await digest(file.path), sha256);
  assert.deepEqual(readdirSync(join(file.path, '..')), [name], 'only the completed download remains');
  await it.stop();
  assert.equal(existsSync(join(docs, 'incoming.img')), false, 'the local server’s cache copy is removed when it stops');
  assert.equal(await digest(file.path), sha256, 'the copy handed to the tool remains available');
});


test('after moving, a missing local server does not silently start cloud polling', async (t) => {
  const it = await station(t);
  await it.start();
  await it.stop();
  it.home.saveConfig({ localApiBinary: join(it.dir, 'not-installed') });
  await assert.rejects(() => it.start(), /still assigned to it.*will not start cloud polling/);
  assert.equal(it.cloud.sent('logOut').length, 1);
});

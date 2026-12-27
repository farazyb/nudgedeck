/* Intent: setup takes a new person's bot token without showing it, and makes them its owner only after they send the code from this computer. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { Prompt } from '../src/cli/prompt.ts';
import { Home } from '../src/core/config.ts';
import { owner } from '../src/core/owner.ts';
import { Store } from '../src/core/store.ts';
import { FakeTelegram, OWNER, TOKEN } from './fake-telegram.ts';

test('setup walks a new person from their token to owning the bot, without showing the token', async (t) => {
  const fake = await FakeTelegram.start();
  const dir = mkdtempSync(join(tmpdir(), 'nudgedeck-setup-'));
  const home = new Home(dir);
  home.saveConfig({ apiBase: fake.url, port: 0 });
  const child = spawn(process.execPath, ['--experimental-strip-types', 'src/cli/main.ts', 'setup'], { env: { ...process.env, NUDGEDECK_HOME: dir } });
  t.after(async () => {
    child.kill();
    await fake.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  let screen = '';
  child.stdout.on('data', (chunk) => (screen += chunk));
  child.stderr.on('data', (chunk) => (screen += chunk));
  const ended = new Promise<number | null>((resolve) => child.on('exit', resolve));
  const shows = async (pattern: RegExp, what: string): Promise<RegExpMatchArray> => {
    await fake.until(() => pattern.test(screen), what);
    return screen.match(pattern)!;
  };

  await shows(/Bot token:/, 'the token question');
  child.stdin.write(`${TOKEN}\n`);
  const [, code] = await shows(/\n {4}([A-Z0-9]{4}-[A-Z0-9]{4})\n/, 'the code');
  fake.send(OWNER, { text: `/start ${code}` });
  await shows(/light or dark\?/, 'the look question');
  child.stdin.write('dark\n');
  await shows(/when you log in\?/, 'the autostart question');
  // "n": a test must not install anything that starts at login.
  child.stdin.write('n\n');
  assert.equal(await ended, 0, screen);

  assert.ok(!screen.includes(TOKEN.split(':')[1]), 'the token was shown');
  assert.match(screen, /not end-to-end encrypted[\s\S]*Bot token:/);
  assert.match(screen, /now answers only Sam/);
  assert.equal(readFileSync(join(dir, 'token'), 'utf8').trim(), TOKEN);
  assert.equal(statSync(join(dir, 'token')).mode & 0o777, 0o600);
  assert.equal(home.config().theme, 'dark');
  const store = new Store(home.database);
  assert.equal(owner(store)?.userId, OWNER.id);
  store.close();
});

test('a token typed in a terminal is not echoed', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  let screen = '';
  const prompt = new Prompt(
    input,
    new Writable({
      write(chunk, _encoding, done) {
        screen += chunk;
        done();
      },
    }),
  );
  const typed = prompt.secret('Bot token:');
  // As a terminal delivers it: the characters, then Return.
  input.write(`${TOKEN}\r`);
  assert.equal(await typed, TOKEN);
  prompt.close();
  assert.ok(!screen.includes(TOKEN.split(':')[1]), screen);
});

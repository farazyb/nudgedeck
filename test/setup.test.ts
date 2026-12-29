/* Setup intent: pair with a private token and let the owner decide separately whether to connect Infinitary and start at login. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { Prompt } from '../src/cli/prompt.ts';
import { Home } from '../src/core/config.ts';
import { owner } from '../src/core/owner.ts';
import { Store } from '../src/core/store.ts';
import { FakeTelegram, OWNER, TOKEN } from './fake-telegram.ts';

test('setup pairs without showing the token and never calls Infinitary when the owner declines', async (t) => {
  const fake = await FakeTelegram.start();
  const dir = mkdtempSync(join(tmpdir(), 'nudgedeck-setup-'));
  const home = new Home(dir);
  home.saveConfig({ apiBase: fake.url, port: 0 });
  const commandRan = join(dir, 'command-ran');
  writeFileSync(join(dir, 'infinitary-axi'), `#!/bin/sh\ntouch '${commandRan}'\n`, { mode: 0o700 });
  const child = spawn(process.execPath, ['--experimental-strip-types', 'src/cli/main.ts', 'setup'], {
    env: { ...process.env, NUDGEDECK_HOME: dir, PATH: `${dir}:${process.env.PATH}` },
  });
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
  // Available browsers and agent tools differ across runners. Decline any optional installs.
  const optional = /Download a small Chromium[^?]*\?|Install the NudgeDeck [^?]*\?|Use Telegram’s local Bot API server\? \[y\/N\]|Connect your Infinitary cards[^?]*\?|Start NudgeDeck automatically when you log in\?/;
  let previous = 0;
  for (;;) {
    await fake.until(() => optional.test(screen.slice(previous)), 'an optional install or autostart question');
    const next = optional.exec(screen.slice(previous))!;
    previous += next.index + next[0].length;
    // The local server is opt-in, so Enter alone must leave it off. "n" for the rest: a test installs nothing.
    child.stdin.write(next[0].includes('local Bot API') ? '\n' : 'n\n');
    if (next[0].includes('when you log in')) break;
  }
  assert.equal(await ended, 0, screen);
  assert.match(screen, /Use Telegram’s local Bot API server\? \[y\/N\]/);
  assert.match(screen, /Connect your Infinitary cards/);
  assert.equal(existsSync(commandRan), false, 'setup called the owner command even though the bridge was declined');

  assert.ok(!screen.includes(TOKEN.split(':')[1]), 'the token was shown');
  assert.match(screen, /not end-to-end encrypted[\s\S]*Bot token:/);
  assert.match(screen, /now answers only Sam/);
  assert.equal(readFileSync(join(dir, 'token'), 'utf8').trim(), TOKEN);
  assert.equal(statSync(join(dir, 'token')).mode & 0o777, 0o600);
  assert.equal(home.config().theme, 'dark');
  assert.equal(home.config().localApi === true, false);
  const store = new Store(home.database);
  assert.equal(owner(store)?.userId, OWNER.id);
  store.close();
});

test('a token typed in a terminal is not echoed, and the up arrow does not bring it back', async () => {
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
  const next = prompt.ask('Theme:');
  input.write('\x1b[A\r');
  assert.equal(await next, '');
  prompt.close();
  assert.ok(!screen.includes(TOKEN.split(':')[1]), screen);
});

test('update refuses on an unpublished build and runs no installer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nudgedeck-update-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Stands where npm would be found, so that a missing guard installs nothing.
  const ran = join(dir, 'ran');
  writeFileSync(join(dir, 'npm'), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
  const child = spawn(process.execPath, ['--experimental-strip-types', 'src/cli/main.ts', 'update'], {
    env: { ...process.env, NUDGEDECK_HOME: dir, PATH: `${dir}:/usr/bin:/bin` },
  });
  let screen = '';
  child.stdout.on('data', (chunk) => (screen += chunk));
  child.stderr.on('data', (chunk) => (screen += chunk));
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));

  assert.equal(code, 1, screen);
  assert.match(screen, /not published to npm yet/);
  assert.equal(existsSync(ran), false);
});

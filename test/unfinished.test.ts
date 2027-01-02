/*
 * Intent, from a person who waited for a question that could not come: setup that ends early says so, on
 * the computer and in the bot, and setup calls itself done only once what runs has the new settings.
 * From the review of that fix: update, too, says the new version runs only once it does.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { Prompt, Stopped } from '../src/cli/prompt.ts';
import { Home } from '../src/core/config.ts';
import { setupUnfinished, startPairing, tryPairing } from '../src/core/owner.ts';
import { Store } from '../src/core/store.ts';
import { FakeTelegram, OWNER, TOKEN } from './fake-telegram.ts';
import { answerSetup } from './helpers.ts';

const UNFINISHED = /NudgeDeck is not fully set up\. Run "nudgedeck setup" to finish it\./;
const WELCOME = /You are now the owner/;
const LOOK = /light or dark\?/;
const SUCCESS = /NudgeDeck is running and starts at login/;

/** A scratch account whose systemctl and launchctl start nothing, so no test reaches the real ones. */
async function account(t: TestContext) {
  const fake = await FakeTelegram.start();
  const root = mkdtempSync(join(tmpdir(), 'nudgedeck-early-'));
  const home = new Home(join(root, 'nudgedeck'));
  writeFileSync(join(root, 'systemctl'), '#!/bin/sh\n', { mode: 0o700 });
  // "print" fails once launchd no longer holds the service.
  writeFileSync(join(root, 'launchctl'), '#!/bin/sh\n[ "$1" != print ]\n', { mode: 0o700 });
  const started: { kill(signal?: NodeJS.Signals): boolean; exited: Promise<number | null> }[] = [];
  t.after(async () => {
    for (const child of started) child.kill('SIGKILL');
    await Promise.all(started.map((child) => child.exited));
    await fake.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const run = (...args: string[]) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', 'src/cli/main.ts', ...args], {
      env: { ...process.env, HOME: root, NUDGEDECK_HOME: home.dir, PATH: `${root}:${process.env.PATH}` },
    });
    let screen = '';
    child.stdout.on('data', (chunk) => (screen += chunk));
    child.stderr.on('data', (chunk) => (screen += chunk));
    const it = {
      screen: () => screen,
      type: (text: string) => void child.stdin.write(text),
      end: () => void child.stdin.end(),
      kill: (signal?: NodeJS.Signals) => child.kill(signal),
      exited: new Promise<number | null>((resolve) => child.on('close', resolve)),
      async shows(pattern: RegExp): Promise<RegExpMatchArray> {
        await fake.until(() => pattern.test(screen), `${args.join(' ')} to show ${pattern.source}`);
        return screen.match(pattern)!;
      },
    };
    started.push(it);
    return it;
  };
  const code = async (setup: ReturnType<typeof run>): Promise<string> => {
    await setup.shows(/Bot token:/);
    setup.type(`${TOKEN}\n`);
    return (await setup.shows(/\n {4}([A-Z0-9]{4}-[A-Z0-9]{4})\n[\s\S]*Waiting…/))[1];
  };
  home.saveConfig({ apiBase: fake.url, port: 0 });
  return {
    fake, home, run, code,
    /** Setup up to the look question, with the owner proved. */
    async paired() {
      const setup = run('setup');
      fake.send(OWNER, { text: `/start ${await code(setup)}` });
      await setup.shows(LOOK);
      return setup;
    },
  };
}

for (const [how, stop] of [
  ['Ctrl+C', (setup) => void setup.kill('SIGINT')],
  ['the end of the input', (setup) => setup.end()],
] as [string, (setup: { kill(signal: NodeJS.Signals): boolean; end(): void }) => void][]) {
  test(`setup ended by ${how} after pairing says what is missing, and so do the bot and the service`, async (t) => {
    const { fake, run, paired } = await account(t);
    const setup = await paired();
    stop(setup);
    assert.equal(await setup.exited, 1);
    assert.match(setup.screen(), UNFINISHED);

    const welcome = fake.texts().find((text) => WELCOME.test(text))!;
    assert.match(welcome, /Setup is not finished yet, so questions do not arrive here yet/);
    assert.doesNotMatch(welcome, /brings questions/);

    const service = run('start');
    await service.shows(UNFINISHED);
    service.kill('SIGTERM');
    await service.exited;

    // The command it names does finish it: the bot is kept, and the service has nothing left to say.
    const again = run('setup');
    await again.shows(/Keep the bot/);
    again.type('\n');
    await again.shows(LOOK);
    again.type('\n');
    await answerSetup(fake, again.screen, again.type, []);
    assert.equal(await again.exited, 0);
    const finished = run('start');
    await finished.shows(/is running on/);
    finished.kill('SIGTERM');
    await finished.exited;
    assert.doesNotMatch(finished.screen(), UNFINISHED);
  });
}

test('Ctrl+C while setup waits for the code ends it with the same words', async (t) => {
  const { run, code } = await account(t);
  const setup = run('setup');
  await code(setup);
  setup.kill('SIGINT');
  assert.equal(await setup.exited, 1);
  assert.match(setup.screen(), UNFINISHED);
});

test('Ctrl+C in a terminal counts even while nothing is asked', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const prompt = new Prompt(input, new PassThrough());
  input.write('\x03');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(prompt.stopped, true);
  await assert.rejects(prompt.ask('Theme:'), Stopped);
});

// As found on a real computer: a token, an owner, no settings, and no mark, which 0.1.0 did not keep.
test('a setup that version 0.1.0 left at the look question is unfinished', (t) => {
  const home = new Home(mkdtempSync(join(tmpdir(), 'nudgedeck-early-')));
  const store = new Store(home.database);
  t.after(() => {
    store.close();
    rmSync(home.dir, { recursive: true, force: true });
  });
  home.saveToken(TOKEN);
  const { code } = startPairing(store, Date.now());
  tryPairing(store, { message_id: 1, date: Math.floor(Date.now() / 1000), from: OWNER, chat: { id: OWNER.id, type: 'private' }, text: code }, Date.now());
  assert.equal(setupUnfinished(home, store), true);
  home.saveConfig({ theme: 'dark' });
  assert.equal(setupUnfinished(home, store), false);
});

test('setup that finishes while an older copy runs succeeds only once a newer one has taken over', async (t) => {
  const { fake, run, paired } = await account(t);
  const first = await paired();
  first.end();
  await first.exited;
  const older = run('start');
  await older.shows(/is running on/);

  const setup = run('setup');
  await setup.shows(/Keep the bot/);
  setup.type('\n');
  await setup.shows(LOOK);
  setup.type('\n');
  await answerSetup(fake, setup.screen, setup.type, [['when you log in', 'y\n']]);
  await setup.shows(/An older NudgeDeck still runs without the new settings\. Stop it[\s\S]*Waiting for it to stop…/);
  assert.doesNotMatch(setup.screen(), SUCCESS);

  older.kill('SIGINT');
  await older.exited;
  assert.doesNotMatch(setup.screen(), SUCCESS);
  // What the system does on its next try.
  run('start');
  assert.equal(await setup.exited, 0);
  assert.match(setup.screen(), SUCCESS);
});

test('setup that is not to start at login says an older copy has to be started again', async (t) => {
  const { fake, run, paired } = await account(t);
  const first = await paired();
  first.end();
  await first.exited;
  const older = run('start');
  await older.shows(/is running on/);
  const setup = run('setup');
  await setup.shows(/Keep the bot/);
  setup.type('\n');
  await setup.shows(LOOK);
  setup.type('\n');
  await answerSetup(fake, setup.screen, setup.type, []);
  assert.equal(await setup.exited, 0);
  assert.match(setup.screen(), /An older NudgeDeck still runs without the new settings\.[^\n]*Then run "nudgedeck start" again\./);
});

test('update that finds an older copy started by hand says how to stop it, and succeeds only once a newer one has taken over', async (t) => {
  const { run, paired } = await account(t);
  const setup = await paired();
  setup.end();
  await setup.exited;
  assert.equal(await run('autostart', 'on').exited, 0);
  const older = run('start');
  await older.shows(/is running on/);

  const update = run('after-update');
  await update.shows(/an older copy still runs\. Stop it: press Ctrl\+C where "nudgedeck start" runs\.[\s\S]*Waiting for it to stop…/);
  older.kill('SIGINT');
  await older.exited;
  assert.doesNotMatch(update.screen(), /is running\./);
  // What the system does on its next try.
  run('start');
  assert.equal(await update.exited, 0);
  assert.match(update.screen(), /NudgeDeck [\d.]+ is running\.\n$/);
});

test('update without start at login says how to stop the older copy and to start the new one', async (t) => {
  const { run, paired } = await account(t);
  const setup = await paired();
  setup.end();
  await setup.exited;
  const older = run('start');
  await older.shows(/is running on/);
  const update = run('after-update');
  assert.equal(await update.exited, 0);
  assert.match(update.screen(), /an older copy still runs\. Stop it: press Ctrl\+C where "nudgedeck start" runs\. Then run "nudgedeck start" again\./);
});

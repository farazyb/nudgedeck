/* Intent: other users of the computer cannot read the token, and no token or key reaches a log or an error. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { after, test } from 'node:test';
import { checkToken } from '../src/core/account.ts';
import { Home } from '../src/core/config.ts';
import { errorText, redact } from '../src/core/redact.ts';
import { TOKEN } from './fake-telegram.ts';
import { world } from './helpers.ts';

const secret = TOKEN.split(':')[1];
const execute = promisify(execFile);

test('the token file and the state are readable by their owner alone', async () => {
  const it = await world();
  after(() => it.close());
  // The first tool's key is what creates the file of keys.
  await it.client();
  assert.equal(statSync(it.home.dir).mode & 0o777, 0o700);
  for (const file of ['token', 'keys.json', 'state.db']) assert.equal(statSync(join(it.home.dir, file)).mode & 0o777, 0o600, file);
});

test('errors from Telegram and from a broken connection never carry the token', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  // Telegram's own refusals reach the log, even one that quotes the request.
  it.fake.fail('sendRichMessage', 400, `Bad Request: wrong request to /bot${TOKEN}/sendRichMessage`);
  await it.call(agent, 'ask', { title: 'Ready?', project: 'recipe-box', actions: [{ label: 'Go' }], wait_seconds: 0 });
  await it.fake.until(() => it.logs.some((l) => l.includes('Telegram refused')), 'the refusal in the log');
  // Nothing listens on this port: the network failure names the address it tried.
  const failure = await checkToken(TOKEN, 'http://127.0.0.1:1').then(() => assert.fail('it answered'), errorText);
  assert.ok(!failure.includes(secret), failure);
  for (const line of it.logs) assert.ok(!line.includes(secret), line);
});

/* Intent: what anyone on this computer offers as a key is not kept, so it can neither fill memory nor hide words. */
test('a key is remembered for hiding only once it is issued or proves true', async () => {
  const home = new Home(mkdtempSync(join(tmpdir(), 'nudgedeck-keys-')));
  home.toolKey('claude-code');
  const { install } = JSON.parse(readFileSync(join(home.dir, 'keys.json'), 'utf8')) as { install: string };
  // The key that would be right for a tool nobody has connected.
  const unissued = `mallory.${createHmac('sha256', install).update('mallory').digest('base64url')}`;
  assert.equal(home.toolOf('mallory.guess'), undefined);
  assert.equal(redact(unissued), unissued);
  assert.equal(home.toolOf(unissued), 'mallory');
  assert.equal(redact(unissued), '[hidden]');
  rmSync(home.dir, { recursive: true, force: true });
});

/* Intent: two first connections at the same moment end with one secret, so both keys work. */
test('two processes that both find no secret end up with the same one', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'nudgedeck-race-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const rounds = 150;
  const script = `
    import { join } from 'node:path';
    import { Home } from ${JSON.stringify(new URL('../src/core/config.ts', import.meta.url).href)};
    const [base, start] = process.argv.slice(1);
    const keys = [];
    for (let i = 0; i < ${rounds}; i++) {
      const home = new Home(join(base, String(i)));
      // Both processes leave this wait together.
      while (Date.now() < Number(start) + i * 4) {}
      keys.push(home.toolKey('claude-code'));
    }
    process.stdout.write(JSON.stringify(keys));`;
  const start = String(Date.now() + 1500);
  const run = async (): Promise<string[]> => {
    const { stdout } = await execute(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script, base, start]);
    return JSON.parse(stdout) as string[];
  };
  const [one, other] = await Promise.all([run(), run()]);
  assert.equal(one.length, rounds);
  assert.deepEqual(one, other);
});

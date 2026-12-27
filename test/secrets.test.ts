/* Intent: other users of the computer cannot read the token, and it never reaches a log or an error. */
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { checkToken } from '../src/core/account.ts';
import { errorText } from '../src/core/redact.ts';
import { TOKEN } from './fake-telegram.ts';
import { world } from './helpers.ts';

const secret = TOKEN.split(':')[1];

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

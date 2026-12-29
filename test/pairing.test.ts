/* Intent: the owner is proved by a short-lived one-time code shown on their own computer; pressing Start alone is not enough. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { owner, pairingState, startPairing, tryPairing } from '../src/core/owner.ts';
import { Store } from '../src/core/store.ts';
import type { Message, User } from '../src/core/telegram.ts';
import { OWNER, STRANGER } from './fake-telegram.ts';
import { world } from './helpers.ts';

const NOW = 1_798_400_000_000;
const from = (user: User, text: string): Message => ({ message_id: 1, date: NOW / 1000, from: user, chat: { id: user.id, type: 'private' }, text });

test('the code proves its sender once, and Start alone proves nothing', () => {
  const store = new Store(':memory:');
  const { code } = startPairing(store, NOW);
  assert.equal(tryPairing(store, from(STRANGER, '/start'), NOW), undefined);
  assert.equal(tryPairing(store, from(OWNER, `/start ${code}`), NOW)?.userId, OWNER.id);
  assert.equal(tryPairing(store, from(STRANGER, code), NOW), undefined);
  assert.equal(owner(store)?.userId, OWNER.id);
});

test('pressing Start on the setup link proves the sender', () => {
  const store = new Store(':memory:');
  const { code } = startPairing(store, NOW);
  // As Telegram delivers it, with the code of this run in the recorded message.
  const { update } = JSON.parse(readFileSync(new URL('./fixtures/start-link.json', import.meta.url), 'utf8')) as { update: { message: Message } };
  const message = { ...update.message, text: update.message.text!.replace('ABCD-EFGH', code) };
  assert.equal(tryPairing(store, message, NOW)?.userId, OWNER.id);
});

// The plan's limits, written out: a code lives ten minutes and survives four wrong tries, not five.
const TEN_MINUTES = 600_000;

test('a code works just before ten minutes have passed and not just after', () => {
  const early = new Store(':memory:');
  const first = startPairing(early, NOW).code;
  assert.equal(tryPairing(early, from(OWNER, first), NOW + TEN_MINUTES - 1000)?.userId, OWNER.id);
  const late = new Store(':memory:');
  const second = startPairing(late, NOW).code;
  assert.equal(tryPairing(late, from(OWNER, second), NOW + TEN_MINUTES + 1000), undefined);
  assert.equal(owner(late), undefined);
  assert.equal(pairingState(late, NOW + TEN_MINUTES + 1000).state, 'expired');
});

test('the right code works after four wrong tries and fails after five', () => {
  for (const [wrong, proved] of [[4, OWNER.id], [5, undefined]] as const) {
    const store = new Store(':memory:');
    const { code } = startPairing(store, NOW);
    for (let i = 0; i < wrong; i++) tryPairing(store, from(STRANGER, `WRNG-000${i}`), NOW);
    tryPairing(store, from(OWNER, code), NOW);
    assert.equal(owner(store)?.userId, proved, `${wrong} wrong tries`);
  }
});

test('queued messages from before a code leave all five tries for the new owner', () => {
  const store = new Store(':memory:');
  try {
    const createdAt = NOW + 250;
    const { code } = startPairing(store, createdAt);
    for (let i = 0; i < 5; i++) {
      tryPairing(store, { ...from(OWNER, 'Hi'), message_id: i + 1, date: NOW / 1000 - 1 }, createdAt);
    }
    assert.deepEqual(pairingState(store, createdAt), { state: 'waiting', tries: 5 });
    // Telegram dates a message in the creation second the same way, even after the code is shown.
    assert.equal(tryPairing(store, { ...from(OWNER, code), message_id: 6 }, createdAt + 500)?.userId, OWNER.id);
  } finally {
    store.close();
  }
});

test('over Telegram, an expired code and a guessed-out code get no answer at all', async () => {
  let clock = NOW;
  const it = await world({ paired: false, now: () => clock });
  after(() => it.close());
  const { store } = it.service.core.ctx;
  const send = (user: User, text: string) => it.fake.send(user, { text, date: clock / 1000 });
  const expired = startPairing(store, clock).code;
  clock += TEN_MINUTES + 1000;
  send(OWNER, expired);
  // Read before the next code exists, or it would only count as a wrong guess at that one.
  await it.fake.until(() => store.meta('offset:7204315566') === '5001', 'the expired code to be read');
  assert.equal(owner(store), undefined);
  const guessed = startPairing(store, clock).code;
  for (let i = 0; i < 5; i++) send(STRANGER, `WRNG-000${i}`);
  send(OWNER, guessed);
  await it.fake.until(() => store.meta('offset:7204315566') === '5007', 'the guesses to be read');
  assert.equal(owner(store), undefined);
  const last = startPairing(store, clock).code;
  send(OWNER, last);
  await it.fake.until(() => it.fake.sent('setMyCommands').length, 'the welcome');
  assert.deepEqual(it.fake.calls.map((c) => [c.method, c.params.chat_id ?? c.params.scope?.chat_id]), [
    ['sendMessage', OWNER.id],
    ['setMyCommands', OWNER.id],
  ]);
});

test('the current owner keeps the bot until the new code is used', () => {
  const store = new Store(':memory:');
  tryPairing(store, from(OWNER, startPairing(store, NOW).code), NOW);
  const moved = startPairing(store, NOW);
  assert.equal(owner(store)?.userId, OWNER.id);
  tryPairing(store, from(STRANGER, moved.code), NOW);
  assert.equal(owner(store)?.userId, STRANGER.id);
});

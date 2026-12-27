/* Intent: the owner is proved by a short-lived one-time code shown on their own computer; pressing Start alone is not enough. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CODE_MINUTES, CODE_TRIES, owner, pairingState, startPairing, tryPairing } from '../src/core/owner.ts';
import { Store } from '../src/core/store.ts';
import type { Message, User } from '../src/core/telegram.ts';
import { OWNER, STRANGER } from './fake-telegram.ts';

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

test('an expired code fails', () => {
  const store = new Store(':memory:');
  const { code } = startPairing(store, NOW);
  assert.equal(tryPairing(store, from(OWNER, code), NOW + CODE_MINUTES * 60_000 + 1), undefined);
  assert.equal(owner(store), undefined);
  assert.equal(pairingState(store, NOW + CODE_MINUTES * 60_000 + 1).state, 'expired');
});

test('guessing is cut off: after the last wrong try even the right code fails', () => {
  const store = new Store(':memory:');
  const { code } = startPairing(store, NOW);
  for (let i = 0; i < CODE_TRIES; i++) tryPairing(store, from(STRANGER, `WRNG-000${i}`), NOW);
  assert.equal(tryPairing(store, from(OWNER, code), NOW), undefined);
  assert.equal(owner(store), undefined);
});

test('the current owner keeps the bot until the new code is used', () => {
  const store = new Store(':memory:');
  tryPairing(store, from(OWNER, startPairing(store, NOW).code), NOW);
  const moved = startPairing(store, NOW);
  assert.equal(owner(store)?.userId, OWNER.id);
  tryPairing(store, from(STRANGER, moved.code), NOW);
  assert.equal(owner(store)?.userId, STRANGER.id);
});

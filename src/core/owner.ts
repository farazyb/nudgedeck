import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import type { Home } from './config.ts';
import type { Store } from './store.ts';
import type { Message } from './telegram.ts';

export const CODE_MINUTES = 10;
export const CODE_TRIES = 5;
const CODE_LIFETIME_MS = CODE_MINUTES * 60_000;
/** No 0, O, 1 or I, which are easy to misread from a terminal. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface Owner {
  userId: number;
  chatId: number;
  name: string;
}

export type PairingState = 'none' | 'waiting' | 'paired' | 'expired' | 'spent';

interface Pairing {
  hash: string;
  expiresAt: number;
  tries: number;
  state: 'waiting' | 'paired' | 'spent';
}

export function owner(store: Store): Owner | undefined {
  const text = store.meta('owner');
  return text ? (JSON.parse(text) as Owner) : undefined;
}

/** Kept from the moment setup takes a bot until its last question is answered. */
export function markSetup(store: Store, unfinished: boolean): void {
  store.setMeta('setup', unfinished ? 'unfinished' : undefined);
}

/** Version 0.1.0 kept no mark, but one it left at the look question has a token and no settings. */
export function setupUnfinished(home: Home, store: Store): boolean {
  return !home.token() || !owner(store) || !home.configured() || store.meta('setup') === 'unfinished';
}

/** Grows each time the chat the service writes to changes, so work begun for the old one can tell. */
export function generation(store: Store): number {
  return Number(store.meta('generation') ?? 0);
}

/** Grows with each disconnect, so work that was under way when it happened is not queued after it. */
export function disconnects(store: Store): number {
  return Number(store.meta('disconnects') ?? 0);
}

/** A number for each thing the owner does, so a slow one cannot undo a later one. */
export function nextChoice(store: Store): number {
  const next = Number(store.meta('choices') ?? 0) + 1;
  store.setMeta('choices', String(next));
  return next;
}

/**
 * The bot or its owner changed. Everything queued or recorded for the old chat is void: message ids,
 * buttons, downloads and commands. Tools' own messages still wait for whoever owns the bot next.
 */
export function handOver(store: Store): void {
  store.tx(() => {
    store.run(`DELETE FROM jobs WHERE json_extract(payload,'$.ownerSession') IS NOT NULL
      OR NOT (kind='files' OR (kind='text' AND json_extract(payload,'$.origin') IS NOT NULL))`);
    store.run("DELETE FROM events WHERE 'owner-extension:' || source IN (SELECT key FROM meta)");
    store.run("UPDATE cards SET status='closed' WHERE status='open' AND 'owner-extension:' || source IN (SELECT key FROM meta)");
    store.run('DELETE FROM albums');
    store.run('DELETE FROM pairing_updates');
    store.run('DELETE FROM messages');
    store.run('DELETE FROM replies WHERE pending=1');
    store.setMeta('generation', String(generation(store) + 1));
  });
}

const clean = (code: string): string => code.toUpperCase().replace(/[^A-Z0-9]/g, '');
const digest = (code: string): string => createHash('sha256').update(clean(code)).digest('hex');

/** A new code replaces any earlier one. The current owner, if any, stays until the new code is used. */
export function startPairing(store: Store, now: number): { code: string; expiresAt: number } {
  const raw = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  const expiresAt = now + CODE_LIFETIME_MS;
  const pairing: Pairing = { hash: digest(raw), expiresAt, tries: CODE_TRIES, state: 'waiting' };
  store.setMeta('pairing', JSON.stringify(pairing));
  return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresAt };
}

function read(store: Store): Pairing | undefined {
  const text = store.meta('pairing');
  return text ? (JSON.parse(text) as Pairing) : undefined;
}

export function pairingState(store: Store, now: number): { state: PairingState; tries: number } {
  const pairing = read(store);
  if (!pairing) return { state: 'none', tries: 0 };
  const state = pairing.state === 'waiting' && now > pairing.expiresAt ? 'expired' : pairing.state;
  return { state, tries: pairing.tries };
}

/**
 * Takes a private message from someone who is not the owner while a code is waiting.
 * A wrong guess is never answered, so a stranger learns nothing.
 */
export function tryPairing(store: Store, message: Message, now: number): Owner | undefined {
  return store.tx(() => {
    const pairing = read(store);
    if (!pairing || pairing.state !== 'waiting' || now > pairing.expiresAt) return undefined;
    // Telegram dates messages in whole seconds. A message in the code's creation second may be new.
    if (message.date < Math.floor((pairing.expiresAt - CODE_LIFETIME_MS) / 1000)) return undefined;
    if (!message.from || message.from.is_bot || message.chat.type !== 'private' || message.chat.id !== message.from.id) return undefined;
    const text = message.text?.trim();
    // Opening a bot sends a bare /start; that is not a guess.
    if (!text || /^\/start(@\w+)?$/.test(text)) return undefined;
    const guess = digest(text.replace(/^\/start(@\w+)?\s+/, ''));
    if (!timingSafeEqual(Buffer.from(guess), Buffer.from(pairing.hash))) {
      pairing.tries -= 1;
      if (pairing.tries <= 0) pairing.state = 'spent';
      store.setMeta('pairing', JSON.stringify(pairing));
      return undefined;
    }
    const found: Owner = { userId: message.from.id, chatId: message.chat.id, name: message.from.first_name || message.from.username || 'the owner' };
    if (owner(store)?.chatId !== found.chatId) handOver(store);
    store.setMeta('pairing', JSON.stringify({ ...pairing, state: 'paired' }));
    store.setMeta('owner', JSON.stringify(found));
    return found;
  });
}

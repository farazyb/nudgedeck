import type { Home } from './config.ts';
import type { Store } from './store.ts';
import { Telegram, type User } from './telegram.ts';
import { dropStaged } from './files.ts';
import { disconnects, handOver, owner } from './owner.ts';
import type { FileRef } from './model.ts';

export interface Bot {
  id: number;
  username: string;
}

/** Asks Telegram whose token this is. Throws if it is refused. */
export async function checkToken(token: string, apiBase: string): Promise<Bot> {
  const me = await new Telegram(token, apiBase).call<User>('getMe');
  return { id: me.id, username: me.username ?? '' };
}

export function botId(token: string): string {
  return token.split(':')[0];
}

/**
 * A different bot has never heard from the owner, so it has to be proved again. The old owner is
 * forgotten before the new token is saved, so there is no moment when one is used with the other.
 */
export function replaceToken(home: Home, store: Store, token: string): { keptOwner: boolean } {
  const previous = home.token();
  const same = previous !== undefined && botId(previous) === botId(token);
  if (!same) forgetOwner(store);
  home.saveToken(token);
  return { keptOwner: same && owner(store) !== undefined };
}

function forgetOwner(store: Store): void {
  store.tx(() => {
    store.setMeta('owner', undefined);
    store.setMeta('pairing', undefined);
    handOver(store);
  });
}

const DISCONNECTED = 'NudgeDeck was disconnected before this was sent.';
const UNCONFIRMED = 'NudgeDeck was disconnected while this was being sent, so it may have arrived.';

/** Forgets the bot and its owner. Open questions close, since nobody can answer them. */
export async function disconnect(home: Home, store: Store): Promise<void> {
  const { token, who } = store.tx(() => {
    // Read together, so the old bot is never paired with a chat that belongs to a new one.
    const was = { token: home.token(), who: owner(store) };
    forgetOwner(store);
    // Kept as failures rather than deleted, so whoever waits on one does not read it as delivered.
    // A request already with Telegram may still arrive, so it is not called unsent until it settles.
    store.run("UPDATE jobs SET status='cancelled', error=? WHERE status='sending'", UNCONFIRMED);
    store.run("UPDATE jobs SET status='failed', error=? WHERE status='pending'", DISCONNECTED);
    store.setMeta('disconnects', String(disconnects(store) + 1));
    store.run("UPDATE cards SET status='closed', closed_note='NudgeDeck was disconnected before this was answered.' WHERE status='open'");
    return was;
  });
  home.forgetToken();
  for (const job of store.all<{ payload: string }>("SELECT payload FROM jobs WHERE kind='files' AND status='failed'")) {
    dropStaged((JSON.parse(job.payload) as { files: FileRef[] }).files);
  }
  if (token && who) {
    await new Telegram(token, home.config().apiBase)
      .call('deleteMyCommands', { scope: { type: 'chat', chat_id: who.chatId } })
      .catch(() => {});
  }
}

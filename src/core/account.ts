/* Changes to which bot and whose account this copy serves. */
import type { Home } from './config.ts';
import type { Store } from './store.ts';
import { Telegram, type User } from './telegram.ts';
import { owner } from './owner.ts';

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

/** A different bot has never heard from the owner, so it has to be proved again. */
export function replaceToken(home: Home, store: Store, token: string): { keptOwner: boolean } {
  const previous = home.token();
  home.saveToken(token);
  const keptOwner = previous !== undefined && botId(previous) === botId(token) && owner(store) !== undefined;
  if (!keptOwner) store.tx(() => {
    store.setMeta('owner', undefined);
    store.setMeta('pairing', undefined);
  });
  return { keptOwner };
}

/** Forgets the bot and its owner. Open questions close, since nobody can answer them. */
export async function disconnect(home: Home, store: Store): Promise<void> {
  const token = home.token();
  const who = owner(store);
  if (token && who) {
    await new Telegram(token, home.config().apiBase)
      .call('deleteMyCommands', { scope: { type: 'chat', chat_id: who.chatId } })
      .catch(() => {});
  }
  home.forgetToken();
  store.tx(() => {
    store.setMeta('owner', undefined);
    store.setMeta('pairing', undefined);
    store.run("UPDATE cards SET status='closed', closed_note='NudgeDeck was disconnected before this was answered.' WHERE status='open'");
    store.run('DELETE FROM jobs');
    store.run('DELETE FROM albums');
    store.run('DELETE FROM messages');
  });
}

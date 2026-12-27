/* Every update from Telegram. Anyone but the owner is dropped here, before anything else looks at it. */
import { confirmAction, cancelReview, pickOption, pressAction, writeAnswer } from './cards.ts';
import { changed, loadCard, type Context, type LoadedCard } from './context.ts';
import { emptyDraft } from './draft.ts';
import type { FileRef, Origin } from './model.ts';
import { attachment, megabytes, RECEIVE_LIMIT, safeName, targetPath, words, type Attachment } from './incoming.ts';
import { owner, pairingState, tryPairing, type Owner } from './owner.ts';
import { enqueue, type Handlers } from './queue.ts';
import { errorText } from './redact.ts';
import { say } from './say.ts';
import { NetworkError, TelegramError, type CallbackQuery, type Message, type TgFile, type Update } from './telegram.ts';

/** What bridges and hooks add to the chat. */
export interface Listeners {
  /** Sources that take plain messages. */
  messages(): string[];
  /** Sources that hear answers and replies on their own cards. */
  hears(source: string): boolean;
  command(name: string): ((argument: string) => Promise<string | void>) | undefined;
  describe(): { name: string; description: string }[];
}

export function emit(ctx: Context, source: string, payload: object): void {
  ctx.store.run('INSERT INTO events(source,payload) VALUES(?,?)', source, JSON.stringify(payload));
  queueMicrotask(() => ctx.signal.emit('event'));
}

export const HELP =
  'NudgeDeck brings questions from your AI tools here.\n' +
  'Tap the buttons under a question, then check your answers and send them. Reply to a question to add words or files to it.';

type Target =
  | { kind: 'reply'; replyId: number; card: number; to: number }
  | { kind: 'write'; card: number; version: number; question: string; text: string; to: number }
  | { kind: 'message'; source: string; text: string; to: number };

interface Download {
  /** When the message arrived; names the folders, so a resumed download fills the same ones. */
  stamp: string;
  files: Attachment[];
  target: Target;
  done: FileRef[];
}

/** Returns work for after the update is committed, such as stopping a button's spinner. */
export function handleUpdate(ctx: Context, listeners: Listeners, update: Update, albumAt: () => void): (() => Promise<void>) | undefined {
  const who = owner(ctx.store);
  const isOwner = (from?: { id: number }, chat?: { id: number; type: string }): boolean =>
    Boolean(who && from && chat && from.id === who.userId && chat.id === who.chatId && chat.type === 'private');

  if (update.callback_query) {
    const query = update.callback_query;
    if (!isOwner(query.from, query.message?.chat)) return undefined;
    const toast = press(ctx, query);
    return async () => {
      await ctx.telegram.call('answerCallbackQuery', { callback_query_id: query.id, ...toast }).catch((error) => ctx.log(errorText(error)));
    };
  }

  if (update.edited_message) {
    const message = update.edited_message;
    if (isOwner(message.from, message.chat)) {
      say(ctx, 'Edits are not passed on. Send the corrected message again.', { replyTo: message.message_id });
    }
    return undefined;
  }

  const message = update.message;
  if (!message) return undefined;
  if (!isOwner(message.from, message.chat)) {
    if (pairingState(ctx.store, ctx.now()).state !== 'waiting') return undefined;
    const paired = tryPairing(ctx.store, message, ctx.now());
    return paired ? () => welcome(ctx, listeners, paired, who) : undefined;
  }
  if (message.media_group_id) {
    ctx.store.run(
      'INSERT OR REPLACE INTO albums(group_id,message_id,payload,at) VALUES(?,?,?,?)',
      message.media_group_id,
      message.message_id,
      JSON.stringify(message),
      ctx.now(),
    );
    queueMicrotask(albumAt);
    return undefined;
  }
  take(ctx, listeners, [message]);
  return undefined;
}

async function welcome(ctx: Context, listeners: Listeners, who: Owner, previous: Owner | undefined): Promise<void> {
  if (previous && previous.chatId !== who.chatId) {
    await ctx.telegram.call('deleteMyCommands', { scope: { type: 'chat', chat_id: previous.chatId } }).catch(() => {});
  }
  if (previous?.chatId !== who.chatId) resendOpen(ctx);
  await registerCommands(ctx, listeners, who).catch((error) => ctx.log(errorText(error)));
  say(ctx, `You are now the owner of this bot, ${who.name}. It answers only you.\n\n${HELP}`);
}

/** A new owner has seen none of the open questions, so each is drawn and sent again. */
function resendOpen(ctx: Context): void {
  ctx.store.tx(() => {
    for (const card of ctx.store.all<{ id: number; version: number }>("SELECT id, version FROM cards WHERE status='open' ORDER BY id")) {
      const sent = ctx.store.get('SELECT 1 FROM messages WHERE card_id=? AND version=?', card.id, card.version);
      // A card never sent still has its job waiting.
      if (!sent) continue;
      ctx.store.run('UPDATE cards SET layout=NULL, draft=? WHERE id=?', JSON.stringify(emptyDraft()), card.id);
      enqueue(ctx, 'card', { id: card.id, version: card.version });
    }
  });
}

/** Commands are listed for the owner's chat only, so others learn nothing from the bot's menu. */
export async function registerCommands(ctx: Context, listeners: Listeners, who: Owner): Promise<void> {
  await ctx.telegram.call('setMyCommands', {
    scope: { type: 'chat', chat_id: who.chatId },
    commands: [{ command: 'help', description: 'What this bot does' }, ...listeners.describe().map((c) => ({ command: c.name, description: c.description }))],
  });
}

const OUT_OF_DATE = { text: 'These buttons are out of date. Use the newest message.', show_alert: true };

function press(ctx: Context, query: CallbackQuery): { text?: string; show_alert?: boolean } {
  const [kind, ...rest] = (query.data ?? '').split(':');
  const id = Number(rest[0]);
  const version = Number(rest[1]);
  const card = Number.isInteger(id) ? loadCard(ctx, id) : undefined;
  if (!card) return OUT_OF_DATE;
  // Only a message this service recorded as this version of this card may act on it.
  const from = ctx.store.get<{ role: string }>(
    'SELECT role FROM messages WHERE chat_id=? AND message_id=? AND card_id=? AND version=?',
    query.message!.chat.id,
    query.message!.message_id,
    id,
    card.version,
  );
  if (!from || version !== card.version) return OUT_OF_DATE;
  if (card.status !== 'open') return { text: card.status === 'answered' ? 'Already answered.' : (card.closed_note ?? 'Closed.'), show_alert: true };

  return ctx.store.tx((): { text?: string; show_alert?: boolean } => {
    if (kind === 'p') pickOption(ctx, card, Number(rest[2]), Number(rest[3]));
    else if (kind === 'w') enqueue(ctx, 'prompt', { id, version, question: Number(rest[2]) });
    else if (kind === 'b') cancelReview(ctx, card);
    else if (kind === 'a' || kind === 'y') {
      const result =
        kind === 'a'
          ? pressAction(ctx, card, Number(rest[2]))
          : confirmAction(ctx, card, Number(rest[2]), Number(rest[3]), rest[4] === 'd' ? 'danger' : 'check');
      if (result === 'answered') {
        emitAnswer(ctx, card);
        return { text: 'Sent.' };
      }
      if (result === 'changed') return { text: 'Your picks changed. Check them again.' };
      if (result === 'missing') return { text: 'A required question has no answer yet.', show_alert: true };
      if (result === 'gone') return OUT_OF_DATE;
    }
    return {};
  });
}

function emitAnswer(ctx: Context, card: LoadedCard): void {
  if (card.source !== 'mcp') emit(ctx, card.source, { kind: 'answer', card: card.id });
}

interface MessageRow {
  role: string;
  card_id: number | null;
  data: string;
  origin: string | null;
}

/** One message, or the messages of one album, from the owner. */
export function take(ctx: Context, listeners: Listeners, messages: Message[]): void {
  const first = messages.find((m) => m.reply_to_message) ?? messages[0];
  const text = messages.map(words).filter(Boolean).join('\n');
  const all = messages.flatMap((m) => attachment(m) ?? []);
  const tooBig = all.filter((f) => (f.size ?? 0) > RECEIVE_LIMIT);
  const files = all.filter((f) => !tooBig.includes(f));
  const at = first.message_id;
  const stamp = ctx.now().toString(36);

  ctx.store.tx(() => {
    for (const file of tooBig) {
      say(ctx, `${safeName(file.name)} is ${megabytes(file.size!)}. A Telegram bot can receive up to 20 MB, so it was not passed on. It is still in this chat.`, {
        replyTo: at,
      });
    }
    if (!text && !files.length) {
      if (!tooBig.length) say(ctx, 'That kind of message cannot be passed on, so nothing was sent.', { replyTo: at });
      return;
    }

    const repliedTo = first.reply_to_message
      ? ctx.store.get<MessageRow>(
          'SELECT role, card_id, data, origin FROM messages WHERE chat_id=? AND message_id=?',
          first.chat.id,
          first.reply_to_message.message_id,
        )
      : undefined;
    const card = repliedTo?.card_id ? loadCard(ctx, repliedTo.card_id) : undefined;

    if (card && repliedTo!.role === 'prompt' && card.status === 'open') {
      const question = (JSON.parse(repliedTo!.data) as { question: string }).question;
      finish(ctx, listeners, { stamp, files, done: [], target: { kind: 'write', card: card.id, version: card.version, question, text, to: at } });
      return;
    }
    if (card) {
      const { id: replyId } = ctx.store.run('INSERT INTO replies(card_id,text,files,pending,at) VALUES(?,?,?,1,?)', card.id, text, '[]', ctx.now());
      finish(ctx, listeners, { stamp, files, done: [], target: { kind: 'reply', replyId, card: card.id, to: at } });
      return;
    }
    if (repliedTo?.origin) {
      const origin = JSON.parse(repliedTo.origin) as Origin;
      say(ctx, `${origin.tool} cannot be reached from here; it only reads answers to its questions. Nothing was passed on.`, { replyTo: at });
      return;
    }
    const command = text.match(/^\/([a-z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
    if (command && !files.length) {
      const name = command[1].toLowerCase();
      const handler = listeners.command(name);
      if (handler) enqueueCommand(ctx, name, command[2] ?? '', at);
      else say(ctx, name === 'start' || name === 'help' ? HELP : `There is no /${name} command here.`);
      return;
    }
    const takers = listeners.messages();
    if (!takers.length) {
      say(ctx, 'No connected tool takes new messages, so this was not passed on. To answer a question, tap its buttons or reply to it.', { replyTo: at });
      return;
    }
    finish(ctx, listeners, { stamp, files, done: [], target: { kind: 'message', source: takers[0], text, to: at } });
  });
}

function enqueueCommand(ctx: Context, name: string, argument: string, to: number): void {
  enqueue(ctx, 'command', { name, argument, to }, { lane: 'downloads' });
}

/** Downloads first when there are files; the words are applied once every file is saved. */
function finish(ctx: Context, listeners: Listeners, download: Download): void {
  if (download.files.length) enqueue(ctx, 'download', download, { lane: 'downloads' });
  else apply(ctx, listeners, download.target, download.done);
}

function apply(ctx: Context, listeners: Listeners, target: Target, files: FileRef[]): void {
  if (target.kind === 'message') {
    emit(ctx, target.source, { kind: 'message', text: target.text, files });
    return;
  }
  const card = loadCard(ctx, target.card);
  if (!card) return;
  if (target.kind === 'write') {
    if (card.status !== 'open' || card.version !== target.version) {
      say(ctx, 'That question no longer takes answers, so your words were not added.', { replyTo: target.to });
      return;
    }
    writeAnswer(ctx, card, target.question, target.text, files);
    return;
  }
  ctx.store.run('UPDATE replies SET files=?, pending=0 WHERE id=?', JSON.stringify(files), target.replyId);
  changed(ctx, card.id);
  if (card.source !== 'mcp' && listeners.hears(card.source)) emit(ctx, card.source, { kind: 'reply', card: card.id, reply: target.replyId });
  else {
    say(ctx, `Kept for ${card.data.origin.tool}. It sees this when it next checks question ${card.id}.`, { replyTo: target.to });
  }
}

export function inboundJobs(ctx: Context, listeners: Listeners): Handlers {
  async function download(job: Download): Promise<void> {
    // Said only once every file is settled, so a retry does not say it twice.
    const failed: string[] = [];
    for (const file of job.files) {
      const name = safeName(file.name);
      const target = targetPath(ctx.home.received, `${job.stamp}-${file.message}`, name);
      try {
        const info = await ctx.telegram.call<TgFile & { file_path: string }>('getFile', { file_id: file.fileId });
        const saved = await ctx.telegram.download(info.file_path, target);
        if (file.size !== undefined && saved.size !== file.size) throw new NetworkError('the file arrived incomplete');
        job.done.push({ name, path: target, ...saved });
      } catch (error) {
        if (!(error instanceof TelegramError) || error.code === 429 || error.code >= 500) throw error;
        failed.push(`${name} could not be received and was not passed on. ${errorText(error)}`);
      }
    }
    ctx.store.tx(() => {
      for (const text of failed) say(ctx, text, { replyTo: job.target.to });
      apply(ctx, listeners, job.target, job.done);
    });
  }

  async function command({ name, argument, to }: { name: string; argument: string; to: number }): Promise<void> {
    const answer = await listeners.command(name)?.(argument);
    if (answer) say(ctx, answer, { replyTo: to });
  }

  return { download, command } as unknown as Handlers;
}

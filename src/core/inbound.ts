import { rmSync } from 'node:fs';
/* Anyone but the owner is dropped here, before anything else looks at an update. */
import { confirmAction, cancelReview, pickOption, pressAction, writeAnswer } from './cards.ts';
import { changed, loadCard, view, type Context, type LoadedCard } from './context.ts';
import { emptyDraft } from './draft.ts';
import type { OwnerEvent } from './extension.ts';
import { cut } from './layout.ts';
import { actionsOf, type FileRef, type Origin } from './model.ts';
import { attachment, fileName, megabytes, targetPath, words, type Attachment } from './incoming.ts';
import { generation, nextChoice, owner, pairingState, tryPairing, type Owner } from './owner.ts';
import { enqueue, retryable, type Handlers, type Work } from './queue.ts';
import { errorText } from './redact.ts';
import { say } from './say.ts';
import { NetworkError, type CallbackQuery, type Message, type Telegram, type TgFile, type Update } from './telegram.ts';

/** What bridges and hooks add to the chat. */
export interface Listeners {
  /** Sources that take plain messages. */
  messages(): string[];
  /** Sources that hear answers and replies on their own cards. */
  hears(source: string): boolean;
  grant(source: string): number | undefined;
  command(name: string): ((argument: string) => Promise<string | void>) | undefined;
  describe(): { name: string; description: string }[];
}

/** The payload is stored as it is now, so later changes to the card do not rewrite what happened. */
export function emit(ctx: Context, source: string, payload: OwnerEvent): void {
  ctx.store.run('INSERT INTO events(source,payload) VALUES(?,?)', source, JSON.stringify(payload));
  queueMicrotask(() => ctx.signal.emit('event'));
}

export const HELP =
  'NudgeDeck brings questions from your AI tools here.\n' +
  'Tap the buttons under a question, then check your answers and send them. Reply to a question to add words or files to it.';

/** The help, with what voice does when transcription is on. */
const help = (ctx: Context): string =>
  ctx.home.config().voice === 'local' ? `${HELP}\nA voice message in English is turned into text on your computer. Other languages are not transcribed.` : HELP;

type Target =
  | { kind: 'reply'; replyId: number; card: number; version: number; text: string; to: number }
  | { kind: 'write'; card: number; version: number; question: string; text: string; to: number; order: number }
  | { kind: 'message'; source: string; text: string; to: number }
  | { kind: 'unavailable'; notice: string; text: string; to: number };

/**
 * What a recording said, in English. `language` is set when some or all of it sounded like another
 * language; the text is empty when all of it did.
 */
export interface Heard {
  text: string;
  language?: string;
}

/** Nothing when speech is not set up. */
export type Transcribe = (path: string, signal: AbortSignal) => Promise<Heard | undefined>;

const VOICE_FAILED = 'Voice transcription failed. The recording was kept.';
const VOICE_OFF = 'Voice transcription is not set up. The recording was kept.';
const NO_SPEECH = 'No speech was understood. The recording was kept.';

/** `code` is what the engine reports, such as "fa" or "de". */
function languageName(code: string): string {
  const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(code);
  return name && name !== code ? name : 'another language';
}

const otherLanguage = (code: string): string =>
  `This sounds like ${languageName(code)}. Voice transcription is English only, so it was not turned into text. The recording was kept.`;

/** Goes with the words, so that neither the owner nor the tool takes them for what was said. */
const partlyOther = (code: string): string =>
  `[Part of this recording sounds like ${languageName(code)}. Voice transcription is English only, so words from that part may be wrong.]`;

interface Download {
  /** When the message arrived; names the folders, so a resumed download fills the same ones. */
  stamp: string;
  files: Attachment[];
  /** Captions of files too large to fetch. */
  refused: string[];
  target: Target;
  ownerSource?: string;
  ownerSession?: number;
}

/** A file's own words, when the file itself did not get through. */
const lost = (file: Attachment): string => (file.words ? `About ${fileName(file.name)}, which was not received: ${file.words}` : '');

const isOwner = (who: Owner | undefined, from?: { id: number }, chat?: { id: number; type: string }): boolean =>
  Boolean(who && from && chat && from.id === who.userId && chat.id === who.chatId && chat.type === 'private');

export function currentOwnerUpdate(who: Owner | undefined, update: Update): boolean {
  const message = update.message ?? update.edited_message;
  return isOwner(who, message?.from, message?.chat) || isOwner(who, update.callback_query?.from, update.callback_query?.message?.chat);
}

/** Returns work for after the update is committed, such as stopping a button's spinner, to be done by the bot that received it. */
export function handleUpdate(ctx: Context, listeners: Listeners, update: Update, albumAt: () => void, pairingOnly = false): ((telegram: Telegram) => Promise<void>) | undefined {
  const who = owner(ctx.store);
  if (pairingOnly && currentOwnerUpdate(who, update)) {
    ctx.store.run('INSERT OR IGNORE INTO pairing_updates(id,payload) VALUES(?,?)', update.update_id, JSON.stringify(update));
    return undefined;
  }
  if (pairingOnly && !update.message) return undefined;

  if (update.callback_query) {
    const query = update.callback_query;
    if (!isOwner(who, query.from, query.message?.chat)) return undefined;
    const toast = press(ctx, query);
    // Telegram refuses a notice over 200 characters.
    if (toast.text) toast.text = cut(toast.text, 200);
    return async (telegram) => {
      await telegram.call('answerCallbackQuery', { callback_query_id: query.id, ...toast }).catch((error) => ctx.log(errorText(error)));
    };
  }

  if (update.edited_message) {
    const message = update.edited_message;
    if (isOwner(who, message.from, message.chat)) {
      say(ctx, 'Edits are not passed on. Send the corrected message again.', { replyTo: message.message_id });
    }
    return undefined;
  }

  const message = update.message;
  if (!message) return undefined;
  if (!isOwner(who, message.from, message.chat)) {
    if (pairingState(ctx.store, ctx.now()).state !== 'waiting') return undefined;
    const paired = tryPairing(ctx.store, message, ctx.now());
    if (paired) welcome(ctx, paired, who);
    return undefined;
  }
  if (message.media_group_id) {
    ctx.store.run(
      'INSERT OR REPLACE INTO albums(group_id,message_id,payload,at,choice) VALUES(?,?,?,?,?)',
      message.media_group_id,
      message.message_id,
      JSON.stringify(message),
      ctx.now(),
      nextChoice(ctx.store),
    );
    queueMicrotask(albumAt);
    return undefined;
  }
  take(ctx, listeners, [message], nextChoice(ctx.store));
  return undefined;
}

/** Queued in the transaction that made them the owner, so a restart cannot lose any of it. */
function welcome(ctx: Context, who: Owner, previous: Owner | undefined): void {
  const moved = previous?.chatId !== who.chatId;
  // Ahead of what tools queued before the move, so a follow-up finds its question to reply to.
  say(ctx, `You are now the owner of this bot, ${who.name}. It answers only you.\n\n${help(ctx)}`, { ahead: true, pairing: true });
  if (previous && moved) enqueue(ctx, 'commands', { remove: previous.chatId, pairing: true });
  enqueue(ctx, 'commands', { pairing: true });
  if (!moved) return;
  // A new owner has seen none of the open questions, so each is drawn and sent again, unpicked.
  for (const card of ctx.store.all<{ id: number; version: number }>("SELECT id, version FROM cards WHERE status='open' ORDER BY id")) {
    ctx.store.run('UPDATE cards SET layout=NULL, draft=? WHERE id=?', JSON.stringify(emptyDraft()), card.id);
    enqueue(ctx, 'card', { id: card.id, version: card.version }, { ahead: true });
  }
}

/** Commands are listed for the owner's chat only, so others learn nothing from the bot's menu. */
export function commandList(ctx: Context, listeners: Listeners): Handlers {
  async function commands({ remove }: { remove?: number }, { telegram }: Work): Promise<void> {
    if (remove !== undefined) {
      await telegram.call('deleteMyCommands', { scope: { type: 'chat', chat_id: remove } }).catch((error) => {
        if (retryable(error)) throw error;
      });
      return;
    }
    const who = owner(ctx.store);
    if (!who) return;
    await telegram.call('setMyCommands', {
      scope: { type: 'chat', chat_id: who.chatId },
      commands: [{ command: 'help', description: 'What this bot does' }, ...listeners.describe().map((c) => ({ command: c.name, description: c.description }))],
    });
  }
  return { commands } as unknown as Handlers;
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
  // A part that was taken back but could not be deleted may still show its buttons.
  if (from.role !== (kind === 'b' || kind === 'y' ? 'review' : 'card')) return OUT_OF_DATE;

  return ctx.store.tx((): { text?: string; show_alert?: boolean } => {
    if (kind === 'p') pickOption(ctx, card, Number(rest[2]), Number(rest[3]), nextChoice(ctx.store));
    else if (kind === 'w') enqueue(ctx, 'prompt', { id, version, question: Number(rest[2]) });
    else if (kind === 'b') cancelReview(ctx, card);
    else if (kind === 'a' || kind === 'y') {
      if (actionsOf(card.data)[Number(rest[2])]?.requiresDesktop) return { text: `Use this button in ${card.data.origin.tool}’s window. Nothing was sent.`, show_alert: true };
      const result =
        kind === 'a'
          ? pressAction(ctx, card, Number(rest[2]))
          : confirmAction(ctx, card, Number(rest[2]), Number(rest[3]), rest[4] === 'd' ? 'danger' : 'check');
      if (result === 'answered') {
        emitAnswer(ctx, card);
        return { text: card.data.externalAnswer ? 'Submitted for delivery.' : 'Sent.' };
      }
      if (result === 'changed') return { text: 'Your picks changed. Check them again.' };
      if (result === 'missing') return { text: 'A required question has no answer yet.', show_alert: true };
      if (result === 'gone') return OUT_OF_DATE;
    }
    return {};
  });
}

function emitAnswer(ctx: Context, card: LoadedCard): void {
  if (card.source !== 'mcp') emit(ctx, card.source, { kind: 'answer', card: view(ctx, loadCard(ctx, card.id)!) });
}

interface MessageRow {
  role: string;
  card_id: number | null;
  version: number | null;
  data: string;
  origin: string | null;
}

/** One message, or the messages of one album, from the owner. `order` places it among their choices. */
export function take(ctx: Context, listeners: Listeners, messages: Message[], order: number): void {
  const first = messages.find((m) => m.reply_to_message) ?? messages[0];
  const all = messages.flatMap((m) => attachment(m) ?? []);
  const limit = ctx.connect().receiveLimit;
  const tooBig = all.filter((f) => (f.size ?? 0) > limit);
  const files = all.filter((f) => !tooBig.includes(f));
  // The words that are not a file's caption; each caption travels with its file.
  const text = messages
    .filter((m) => !attachment(m))
    .map(words)
    .filter(Boolean)
    .join('\n');
  // Kept apart from typed words: on its own, a refused file's caption never replaces an answer.
  const refused = tooBig.map(lost).filter(Boolean);
  const at = first.message_id;
  const stamp = ctx.now().toString(36);

  // A voice note still gets its transcript even if the destination will not accept it.
  const unavailable = (notice: string): void => {
    finish(ctx, listeners, { stamp, files: files.filter((f) => f.voice), refused, target: { kind: 'unavailable', notice, text, to: at } });
  };

  ctx.store.tx(() => {
    for (const file of tooBig) {
      say(ctx, `${fileName(file.name)} is ${megabytes(file.size!)}. A Telegram bot can receive up to ${limit / (1024 * 1024)} MB, so it was not passed on. It is still in this chat.`, {
        replyTo: at,
      });
    }
    if (!text && !files.length && !refused.length) {
      if (!tooBig.length) say(ctx, 'That kind of message cannot be passed on, so nothing was sent.', { replyTo: at });
      return;
    }

    const repliedTo = first.reply_to_message
      ? ctx.store.get<MessageRow>(
          'SELECT role, card_id, version, data, origin FROM messages WHERE chat_id=? AND message_id=?',
          first.chat.id,
          first.reply_to_message.message_id,
        )
      : undefined;
    const card = repliedTo?.card_id ? loadCard(ctx, repliedTo.card_id) : undefined;

    if (card && ctx.store.meta(`owner-extension:${card.source}`) !== undefined && listeners.grant(card.source) !== generation(ctx.store)) {
      unavailable('This connection is no longer enabled. Nothing was passed on.');
      return;
    }
    if (card && repliedTo!.role === 'prompt') {
      // A prompt belongs to the version it asked about; words written to it never reach another.
      if (card.status !== 'open' || card.version !== repliedTo!.version) {
        unavailable(CLOSED_PROMPT);
        return;
      }
      const question = (JSON.parse(repliedTo!.data) as { question: string }).question;
      if (files.some((f) => f.voice) && card.data.questions?.find((q) => q.name === question)?.kind !== 'text') {
        unavailable('Voice does not change choices. Tap an option or type your write-in answer.');
        return;
      }
      finish(ctx, listeners, { stamp, files, refused, target: { kind: 'write', card: card.id, version: card.version, question, text, to: at, order } });
      return;
    }
    if (card) {
      const { id: replyId } = ctx.store.run('INSERT INTO replies(card_id,text,files,pending,at) VALUES(?,?,?,1,?)', card.id, text, '[]', ctx.now());
      finish(ctx, listeners, { stamp, files, refused, target: { kind: 'reply', replyId, card: card.id, version: repliedTo!.version!, text, to: at } });
      return;
    }
    if (repliedTo?.origin) {
      const origin = JSON.parse(repliedTo.origin) as Origin;
      unavailable(`${origin.tool} cannot be reached from here; it only reads answers to its questions. Nothing was passed on.`);
      return;
    }
    const command = (first.text ?? '').match(/^\/([a-z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
    if (command && !files.length) {
      const name = command[1].toLowerCase();
      const handler = listeners.command(name);
      if (handler) enqueueCommand(ctx, name, command[2] ?? '', at);
      else say(ctx, name === 'start' || name === 'help' ? help(ctx) : `There is no /${name} command here.`);
      return;
    }
    const takers = listeners.messages();
    if (!takers.length) {
      unavailable('No connected tool takes new messages, so this was not passed on. To answer a question, tap its buttons or reply to it.');
      return;
    }
    finish(ctx, listeners, { stamp, files, refused, target: { kind: 'message', source: takers[0], text, to: at } });
  });
}

function enqueueCommand(ctx: Context, name: string, argument: string, to: number): void {
  enqueue(ctx, 'command', { name, argument, to }, { lane: 'downloads' });
}

const CLOSED_PROMPT = 'That question no longer takes answers, so your words were not added.';

/** Downloads first when there are files; the words are applied once every file is settled. */
function finish(ctx: Context, listeners: Listeners, download: Download): void {
  const { target } = download;
  const source = target.kind === 'message' ? target.source : target.kind === 'unavailable' ? undefined : loadCard(ctx, target.card)?.source;
  const grant = source === undefined ? undefined : listeners.grant(source);
  const lane = download.files.some((f) => f.voice) ? 'speech' : 'downloads';
  if (download.files.length) enqueue(ctx, 'download', { ...download, ownerSource: grant === undefined ? undefined : source, ownerSession: grant }, { lane });
  else apply(ctx, listeners, download.target, [], download.refused);
}

/** `saved` are the files that arrived and `missed` the captions of those that did not. */
function apply(ctx: Context, listeners: Listeners, target: Target, saved: FileRef[], missed: string[]): boolean {
  if (target.kind === 'unavailable') {
    say(ctx, target.notice, { replyTo: target.to });
    return false;
  }
  const plain = target.text;
  const text = [plain, ...saved.map((f) => f.caption), ...missed].filter(Boolean).join('\n');
  if (target.kind === 'message') {
    if (text || saved.length) emit(ctx, target.source, { kind: 'message', text, files: saved, messageId: target.to });
    return Boolean(text || saved.length);
  }
  const card = loadCard(ctx, target.card);
  if (!card) return false;
  if (target.kind === 'write') {
    // Nothing that was meant as the answer arrived, so the earlier one stands.
    if (!plain && !saved.length) return false;
    if (card.status !== 'open' || card.version !== target.version) {
      say(ctx, CLOSED_PROMPT, { replyTo: target.to });
      return false;
    }
    if (!writeAnswer(ctx, card, target.question, text, saved, target.order)) {
      say(ctx, 'You answered that question again since, so this was not added.', { replyTo: target.to });
      return false;
    }
    return true;
  }
  if (!text && !saved.length) {
    ctx.store.run('DELETE FROM replies WHERE id=?', target.replyId);
    return false;
  }
  ctx.store.run('UPDATE replies SET text=?, files=?, pending=0 WHERE id=?', text, JSON.stringify(saved), target.replyId);
  changed(ctx, card.id);
  if (card.source !== 'mcp' && listeners.hears(card.source)) {
    const now = view(ctx, card);
    emit(ctx, card.source, { kind: 'reply', card: now, reply: now.replies.find((r) => r.id === target.replyId)!, shownVersion: target.version });
  } else {
    say(ctx, `Kept for ${card.data.origin.tool}. It sees this when it next checks question ${card.id}.`, {
      replyTo: target.to,
      card: { id: card.id, version: card.version },
    });
  }
  return true;
}

export function inboundJobs(ctx: Context, listeners: Listeners, signal: AbortSignal, transcribe?: Transcribe): Handlers {
  async function download(job: Download, work: Work): Promise<void> {
    if (job.ownerSource !== undefined && listeners.grant(job.ownerSource) !== job.ownerSession) return;
    const saved: FileRef[] = [];
    const missed: Attachment[] = [];
    const transcripts: { message: number; text: string }[] = [];
    // The owner's recordings stay on this computer, whatever becomes of the message.
    const recordings = new Set<string>();
    // Said only once every file is settled, so a retry does not say it twice.
    const why: string[] = [];
    let kept = false;
    try {
      for (const file of job.files) {
        if (!work.current()) return;
        const name = fileName(file.name);
        try {
          const limit = work.telegram.receiveLimit;
          if ((file.size ?? 0) > limit) throw new Error(`It is ${megabytes(file.size!)}; the active download limit is ${limit / (1024 * 1024)} MB. It is still in this chat.`);
          const info = await work.telegram.call<TgFile & { file_path: string }>('getFile', { file_id: file.fileId });
          if (!work.current()) return;
          const target = targetPath(ctx.home.received, `${job.stamp}-${file.message}`, name);
          const got = await work.telegram.download(info.file_path, target, file.size ?? info.file_size);
          if (file.voice) {
            recordings.add(target);
            if (!work.current()) return;
            let heard: Heard | undefined;
            let failed = false;
            try {
              heard = await transcribe?.(target, signal);
            } catch {
              // Never disclose worker output or environment details in chat or logs.
              failed = true;
            }
            if (signal.aborted) throw new NetworkError('Voice transcription stopped with the service');
            let text = heard?.text.trim();
            if (text) {
              if (heard!.language) text = `${partlyOther(heard!.language)}\n${text}`;
              transcripts.push({ message: file.message, text });
              // Treat the transcript as words, not as a command or a synthetic Telegram update.
              if (file.words) job.target.text = [job.target.text, file.words].filter(Boolean).join('\n');
              continue;
            }
            why.push(failed ? VOICE_FAILED : heard === undefined ? VOICE_OFF : heard.language ? otherLanguage(heard.language) : NO_SPEECH);
          }
          saved.push({ name, path: target, ...got, ...(file.words ? { caption: file.words } : {}) });
        } catch (error) {
          if (retryable(error)) throw error;
          missed.push(file);
          why.push(`${name} could not be received and was not passed on. ${errorText(error)}`);
        }
      }
      work.done(() => {
        for (const text of why) say(ctx, text, { replyTo: job.target.to });
        for (const { message, text } of transcripts) say(ctx, text, { head: 'What I understood', replyTo: message, replyOnEveryPart: true });
        job.target.text = [job.target.text, ...transcripts.map(({ text }) => text)].filter(Boolean).join('\n');
        kept = apply(ctx, listeners, job.target, saved, job.refused.concat(missed.map(lost)).filter(Boolean));
      });
    } finally {
      if (!kept) for (const { path } of saved) if (!recordings.has(path)) rmSync(path, { force: true });
    }
  }

  async function command({ name, argument, to }: { name: string; argument: string; to: number }, work: Work): Promise<void> {
    const answer = await listeners.command(name)?.(argument);
    work.done(() => {
      if (answer) say(ctx, answer, { replyTo: to });
    });
  }

  return { download, command } as unknown as Handlers;
}

/* The queued jobs that put things in the chat. Each records what Telegram confirmed before it ends. */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { changed, clock, label, loadCard, saveDraft, type Context, type LoadedCard } from './context.ts';
import { fieldWords, resolve } from './draft.ts';
import { chunks, parts, richBlocks, rowsFor, type Block, type Layout, type Part } from './layout.ts';
import { actionsOf, type Answer, type FileRef, type Origin } from './model.ts';
import { owner } from './owner.ts';
import type { Handlers } from './queue.ts';
import { errorText } from './redact.ts';
import { textBlocks } from './render/text.ts';
import { TelegramError, type Message, type RichBlock, type Upload } from './telegram.ts';

const MEDIA_PER_MESSAGE = 50;

interface CardMessage {
  message_id: number;
  data: string;
}

/** What one sent message of a card holds, so it can be edited later without drawing it again. */
interface Sent {
  part: number;
  mode: Layout['mode'];
  blocks: Block[];
  /** The last message of a rich card carries its footer note. */
  last: boolean;
}

/** Only the current owner's chat: after a move, the old chat's messages are out of reach. */
const cardMessages = (ctx: Context, id: number, version: number): CardMessage[] =>
  ctx.store.all<CardMessage>(
    "SELECT message_id, data FROM messages WHERE card_id=? AND version=? AND role='card' AND chat_id=? ORDER BY message_id",
    id,
    version,
    owner(ctx.store)?.chatId ?? 0,
  );

export function record(ctx: Context, chatId: number, messageId: number, role: string, data: object, card?: { id: number; version: number }, origin?: Origin): void {
  ctx.store.run(
    'INSERT OR REPLACE INTO messages(chat_id,message_id,card_id,version,role,data,origin) VALUES(?,?,?,?,?,?,?)',
    chatId,
    messageId,
    card?.id ?? null,
    card?.version ?? null,
    role,
    JSON.stringify(data),
    origin ? JSON.stringify(origin) : null,
  );
}

/** Telegram lists a photo's sizes in no promised order; the largest is the one to keep. */
function photos(blocks: RichBlock[]): string[] {
  return blocks.flatMap((b) => {
    if (b.type === 'photo' && b.photo?.length) return [b.photo.reduce((a, c) => (c.width * c.height > a.width * a.height ? c : a)).file_id];
    return b.blocks ? photos(b.blocks) : [];
  });
}

/** Puts Telegram's file ids, which come back in the order sent, into the blocks, so edits reuse the pictures. */
function keepFileIds(blocks: Block[], ids: string[]): Block[] {
  return blocks.map((b) => {
    if (b.t === 'picture') return { t: 'picture', fileId: b.fileId ?? ids.shift(), width: b.width, height: b.height };
    if (b.t === 'details') return { ...b, blocks: keepFileIds(b.blocks, ids) };
    return b;
  });
}

function pictureFiles(blocks: Block[]): string[] {
  return blocks.flatMap((b) => (b.t === 'picture' && b.file ? [b.file] : b.t === 'details' ? pictureFiles(b.blocks) : []));
}

/** Splits a very long card so no message passes Telegram's media limit. */
export function messagesOf(blocks: Block[]): Block[][] {
  const out: Block[][] = [[]];
  let media = 0;
  for (const block of blocks) {
    const count = pictureFiles([block]).length;
    if (media + count > MEDIA_PER_MESSAGE && out[out.length - 1].length) {
      out.push([]);
      media = 0;
    }
    out[out.length - 1].push(block);
    media += count;
  }
  return out;
}

export function footer(ctx: Context, card: LoadedCard): string | undefined {
  if (card.status === 'closed') return card.closed_note ?? 'Closed.';
  if (card.status !== 'answered' || !card.answer) return undefined;
  const answer = JSON.parse(card.answer) as Answer;
  const when = `Answered from Telegram at ${clock(answer.at)}.`;
  const tool = card.data.origin.tool;
  return card.delivered_at
    ? `${when} ${tool} received it at ${clock(card.delivered_at)}.`
    : `${when} ${tool} gets it when it checks question ${card.id}.`;
}

export function deliveryJobs(ctx: Context): Handlers {
  const folder = (id: number, version: number): string => join(ctx.home.outgoing, `card-${id}-${version}`);

  async function draw(card: LoadedCard): Promise<Layout> {
    const stored = card.layout ? (JSON.parse(card.layout) as Layout) : undefined;
    if (stored?.version === card.version) return stored;
    let layout: Layout;
    try {
      const config = ctx.home.config();
      const blocks = await ctx.renderer.draw(card.data, folder(card.id, card.version), config.theme);
      layout = { version: card.version, mode: 'rich', blocks };
    } catch (error) {
      ctx.log(`card ${card.id} could not be drawn, sending it as text: ${errorText(error)}`);
      layout = { version: card.version, mode: 'text', blocks: textBlocks(card.data) };
    }
    keep(card.id, layout);
    return layout;
  }

  const keep = (id: number, layout: Layout): void => {
    ctx.store.run('UPDATE cards SET layout=? WHERE id=? AND version=?', JSON.stringify(layout), id, layout.version);
  };

  const firstMessage = (id: number): number | undefined => cardMessages(ctx, id, loadCard(ctx, id)?.version ?? 1)[0]?.message_id;

  const uploadsFor = (card: LoadedCard, files: string[]): Record<string, Upload> =>
    Object.fromEntries(files.map((file) => [file, { path: join(folder(card.id, card.version), file), name: file, mime: 'image/png' }]));

  async function sendRich(card: LoadedCard, chat: number, layout: Layout): Promise<void> {
    const groups = messagesOf(layout.blocks);
    const sent = new Set(cardMessages(ctx, card.id, card.version).map((m) => (JSON.parse(m.data) as Sent).part));
    for (const [part, blocks] of groups.entries()) {
      if (sent.has(part)) continue;
      const current = loadCard(ctx, card.id)!;
      const last = part === groups.length - 1;
      const message = await ctx.telegram.call<Message>(
        'sendRichMessage',
        {
          chat_id: chat,
          rich_message: {
            blocks: richBlocks({ ...layout, blocks }, current.data, current.picks, card.id, current.status === 'open', last ? footer(ctx, current) : undefined),
            skip_entity_detection: true,
          },
        },
        uploadsFor(card, pictureFiles(blocks)),
      );
      const data: Sent = { part, mode: 'rich', blocks: keepFileIds(blocks, photos(message.rich_message?.blocks ?? [])), last };
      record(ctx, chat, message.message_id, 'card', data, card);
    }
  }

  async function sendParts(card: LoadedCard, chat: number, layout: Layout): Promise<void> {
    const list: Part[] = parts(layout);
    const sent = new Set(cardMessages(ctx, card.id, card.version).map((m) => (JSON.parse(m.data) as Sent).part));
    for (const [index, part] of list.entries()) {
      if (sent.has(index)) continue;
      const current = loadCard(ctx, card.id)!;
      const keyboard = current.status === 'open' ? part.holds.flatMap((b) => rowsFor(b, current.data, current.picks, card.id, card.version, true)) : [];
      const markup = keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {};
      const message = part.picture
        ? await ctx.telegram.call<Message>(
            'sendPhoto',
            { chat_id: chat, ...(part.picture.fileId ? { photo: part.picture.fileId } : {}), ...markup },
            part.picture.fileId ? {} : { photo: uploadsFor(card, [part.picture.file!])[part.picture.file!] },
          )
        : await ctx.telegram.call<Message>('sendMessage', { chat_id: chat, text: part.text, link_preview_options: { is_disabled: true }, ...markup });
      const data: Sent = { part: index, mode: layout.mode, blocks: part.holds, last: index === list.length - 1 };
      record(ctx, chat, message.message_id, 'card', data, card);
    }
  }

  /** Rich first; ordinary pictures if Telegram refuses it; text if it refuses those too. A card never goes missing. */
  async function sendCard({ id, version }: { id: number; version: number }): Promise<void> {
    const card = loadCard(ctx, id);
    const chat = owner(ctx.store)?.chatId;
    if (!card || !chat || card.version !== version || card.status === 'closed') return;
    let layout = await draw(card);
    for (;;) {
      try {
        if (layout.mode === 'rich') await sendRich(card, chat, layout);
        else await sendParts(card, chat, layout);
        break;
      } catch (error) {
        if (!(error instanceof TelegramError) || error.code !== 400) throw error;
        // Once part of a card is in the chat, its shape is fixed; a refusal then fails the job.
        if (layout.mode === 'text') throw error;
        ctx.log(`Telegram refused card ${id} as ${layout.mode}: ${errorText(error)}`);
        const next: Layout = layout.mode === 'rich' ? { ...layout, mode: 'pictures' } : { version, mode: 'text', blocks: textBlocks(card.data) };
        for (const m of cardMessages(ctx, id, version)) {
          await ctx.telegram.call('deleteMessage', { chat_id: chat, message_id: m.message_id }).catch(() => {});
          ctx.store.run('DELETE FROM messages WHERE chat_id=? AND message_id=?', chat, m.message_id);
        }
        layout = next;
        keep(id, layout);
      }
    }
    rmSync(folder(id, version), { recursive: true, force: true });
    // Picks or an answer made while later parts were going out reach the earlier ones too.
    const now = loadCard(ctx, id)!;
    if (now.status !== 'open' || now.picks.rev > 0) await refresh({ id });
  }

  const unchanged = (error: unknown): boolean =>
    error instanceof TelegramError && /not modified|message to edit not found|message can't be edited/.test(error.message);

  async function edit(chat: number, message: CardMessage, card: LoadedCard, open: boolean, note: string | undefined): Promise<void> {
    const data = JSON.parse(message.data) as Sent;
    try {
      if (data.mode === 'rich') {
        const layout: Layout = { version: card.version, mode: 'rich', blocks: data.blocks };
        await ctx.telegram.call('editMessageText', {
          chat_id: chat,
          message_id: message.message_id,
          rich_message: { blocks: richBlocks(layout, card.data, card.picks, card.id, open, data.last ? note : undefined), skip_entity_detection: true },
        });
      } else {
        const keyboard = open ? data.blocks.flatMap((b) => rowsFor(b, card.data, card.picks, card.id, card.version, true)) : [];
        if (data.blocks.length) {
          await ctx.telegram.call('editMessageReplyMarkup', { chat_id: chat, message_id: message.message_id, reply_markup: { inline_keyboard: keyboard } });
        }
      }
    } catch (error) {
      if (!unchanged(error)) throw error;
    }
  }

  async function refresh({ id }: { id: number }): Promise<void> {
    const card = loadCard(ctx, id);
    const chat = owner(ctx.store)?.chatId;
    if (!card || !chat) return;
    for (const message of cardMessages(ctx, id, card.version)) await edit(chat, message, card, card.status === 'open', footer(ctx, card));
  }

  /** The old version of a revised card: no buttons, and a pointer to the new one. */
  async function retire({ id, version }: { id: number; version: number }): Promise<void> {
    const card = loadCard(ctx, id);
    const chat = owner(ctx.store)?.chatId;
    if (!card || !chat) return;
    const note = 'Replaced by a newer version below.';
    for (const message of cardMessages(ctx, id, version)) {
      await edit(chat, message, { ...card, version }, false, note);
      if ((JSON.parse(message.data) as Sent).mode !== 'rich') await reply(chat, note, message.message_id, { id, version });
    }
  }

  async function reply(chat: number, text: string, to: number, card?: { id: number; version: number }): Promise<void> {
    const message = await ctx.telegram.call<Message>('sendMessage', {
      chat_id: chat,
      text,
      reply_parameters: { message_id: to, allow_sending_without_reply: true },
    });
    record(ctx, chat, message.message_id, 'notice', {}, card);
  }

  /** A card closed elsewhere and shown as ordinary messages gets its note as a reply, since there is no footer to edit. */
  async function note({ id, text }: { id: number; text: string }): Promise<void> {
    const card = loadCard(ctx, id);
    const chat = owner(ctx.store)?.chatId;
    if (!card || !chat) return;
    const first = cardMessages(ctx, id, card.version)[0];
    if (first && (JSON.parse(first.data) as Sent).mode !== 'rich') await reply(chat, text, first.message_id, card);
  }

  function reviewText(card: LoadedCard): { text: string; keyboard: object[][] } | undefined {
    const review = card.picks.review;
    const action = review && actionsOf(card.data)[review.action];
    if (!review || !action) return undefined;
    const resolved = resolve(card.data, card.picks, action);
    const lines: string[] = [];
    for (const [i, q] of (card.data.questions ?? []).entries()) {
      const field = resolved.fields[q.name];
      const words = fieldWords(q, field);
      lines.push(`${i + 1}. ${q.label}`, `→ ${words ? `${field.defaulted ? '(default) ' : ''}${words}` : 'nothing chosen'}`, '');
    }
    const head = review.step === 'danger' ? `“${action.label}” is marked as dangerous. Send it anyway?` : 'Check your answers';
    const missing = resolved.missing.map((q) => `Missing: question ${(card.data.questions ?? []).indexOf(q) + 1} “${q.label}” is required.`);
    const button = actionsOf(card.data).length > 1 || action.id !== 'send' ? action.label : undefined;
    const text = [head, `${label(card.data)}: ${card.data.title}`, '', ...lines, ...(button && review.step === 'check' ? [`Button: ${button}`] : []), ...missing]
      .join('\n')
      .trim();
    const row: object[] = [];
    if (!resolved.missing.length) {
      row.push({
        text: review.step === 'danger' ? `Yes, ${button ?? 'send'}` : button ? `Send: ${button}` : 'Send',
        callback_data: `y:${card.id}:${card.version}:${review.action}:${card.picks.rev}:${review.step === 'danger' ? 'd' : 'c'}`,
        style: review.step === 'danger' ? 'danger' : 'success',
      });
    }
    row.push({ text: card.data.questions?.length ? 'Change' : 'Back', callback_data: `b:${card.id}:${card.version}` });
    return { text: chunks(text)[0], keyboard: [row] };
  }

  async function review({ id }: { id: number }): Promise<void> {
    const card = loadCard(ctx, id);
    const chat = owner(ctx.store)?.chatId;
    if (!card || !chat || card.status !== 'open') return;
    const content = reviewText(card);
    if (!content) return;
    const markup = { reply_markup: { inline_keyboard: content.keyboard } };
    const existing = card.picks.review!.messageId;
    if (existing) {
      try {
        await ctx.telegram.call('editMessageText', { chat_id: chat, message_id: existing, text: content.text, ...markup });
        return;
      } catch (error) {
        if (error instanceof TelegramError && /not modified/.test(error.message)) return;
        if (!unchanged(error)) throw error;
      }
    }
    const to = cardMessages(ctx, id, card.version).at(-1)?.message_id;
    const message = await ctx.telegram.call<Message>('sendMessage', {
      chat_id: chat,
      text: content.text,
      ...(to ? { reply_parameters: { message_id: to, allow_sending_without_reply: true } } : {}),
      ...markup,
    });
    ctx.store.tx(() => {
      record(ctx, chat, message.message_id, 'review', {}, card);
      const now = loadCard(ctx, id)!;
      if (now.picks.review) saveDraft(ctx, id, { ...now.picks, review: { ...now.picks.review, messageId: message.message_id } });
      else {
        ctx.store.run("INSERT INTO jobs(lane,kind,payload,status) VALUES('chat','delete',?,'pending')", JSON.stringify({ messageId: message.message_id }));
        ctx.signal.emit('job');
      }
    });
  }

  /** The review turns into the record of what was sent. */
  async function sent({ id, messageId }: { id: number; action: number; messageId?: number }): Promise<void> {
    const card = loadCard(ctx, id);
    const chat = owner(ctx.store)?.chatId;
    if (!card?.answer || !chat || !messageId) return;
    const answer = JSON.parse(card.answer) as Answer;
    const lines = (card.data.questions ?? []).flatMap((q, i) => {
      const field = answer.fields[q.name];
      const words = field ? fieldWords(q, field) : '';
      return words ? [`${i + 1}. ${words}${field.defaulted ? ' (default)' : ''}`] : [];
    });
    const action = actionsOf(card.data).find((a) => a.id === answer.action);
    const head = `Sent at ${clock(answer.at)}${action && action.id !== 'send' ? `: ${action.label}` : ''}`;
    try {
      await ctx.telegram.call('editMessageText', { chat_id: chat, message_id: messageId, text: chunks([head, ...lines].join('\n'))[0] });
    } catch (error) {
      if (!unchanged(error)) throw error;
    }
  }

  async function remove({ messageId }: { messageId: number }): Promise<void> {
    const chat = owner(ctx.store)?.chatId;
    if (!chat) return;
    try {
      await ctx.telegram.call('deleteMessage', { chat_id: chat, message_id: messageId });
    } catch (error) {
      if (!(error instanceof TelegramError) || error.code !== 400) throw error;
    }
  }

  async function prompt({ id, version, question }: { id: number; version: number; question: number }): Promise<void> {
    const card = loadCard(ctx, id);
    const chat = owner(ctx.store)?.chatId;
    const q = card?.data.questions?.[question];
    if (!card || !q || !chat || card.version !== version || card.status !== 'open') return;
    const to = cardMessages(ctx, id, version).at(-1)?.message_id;
    const message = await ctx.telegram.call<Message>('sendMessage', {
      chat_id: chat,
      text: `Write your answer to question ${question + 1}: ${q.label}\nReply to this message. A file or a voice message works too.`,
      reply_markup: { force_reply: true, input_field_placeholder: 'Your answer' },
      ...(to ? { reply_parameters: { message_id: to, allow_sending_without_reply: true } } : {}),
    });
    record(ctx, chat, message.message_id, 'prompt', { question: q.name }, card);
  }

  /** One message; longer text is queued as several of these, so a retry never repeats an earlier one. */
  async function text(payload: { text: string; bold?: number; replyTo?: number; origin?: Origin; card?: number }): Promise<void> {
    const chat = owner(ctx.store)?.chatId;
    if (!chat) return;
    const to = payload.replyTo ?? (payload.card ? firstMessage(payload.card) : undefined);
    const message = await ctx.telegram.call<Message>('sendMessage', {
      chat_id: chat,
      text: payload.text,
      link_preview_options: { is_disabled: true },
      ...(payload.bold ? { entities: [{ type: 'bold', offset: 0, length: payload.bold }] } : {}),
      ...(to ? { reply_parameters: { message_id: to, allow_sending_without_reply: true } } : {}),
    });
    record(ctx, chat, message.message_id, payload.origin ? 'tool' : 'notice', {}, undefined, payload.origin);
  }

  async function files(payload: { files: FileRef[]; caption: string; origin: Origin; replyTo?: number; card?: number }): Promise<void> {
    const chat = owner(ctx.store)?.chatId;
    if (!chat) return;
    const to = payload.replyTo ?? (payload.card ? firstMessage(payload.card) : undefined);
    const reply = to ? { reply_parameters: { message_id: to, allow_sending_without_reply: true } } : {};
    let messages: Message[];
    if (payload.files.length === 1) {
      const file = payload.files[0];
      messages = [
        await ctx.telegram.call<Message>(
          'sendDocument',
          // Without this Telegram may turn a video or GIF into something re-encoded.
          { chat_id: chat, caption: payload.caption, disable_content_type_detection: true, ...reply },
          { document: { path: file.path, name: file.name } },
        ),
      ];
    } else {
      messages = await ctx.telegram.call<Message[]>(
        'sendMediaGroup',
        {
          chat_id: chat,
          // The caption goes on the last file, where Telegram shows it under the whole group.
          media: payload.files.map((_, i) => ({ type: 'document', media: `attach://f${i}`, disable_content_type_detection: true, ...(i === payload.files.length - 1 ? { caption: payload.caption } : {}) })),
          ...reply,
        },
        Object.fromEntries(payload.files.map((file, i) => [`f${i}`, { path: file.path, name: file.name }])),
      );
    }
    ctx.store.tx(() => {
      for (const message of messages) record(ctx, chat, message.message_id, 'tool', {}, undefined, payload.origin);
    });
    for (const file of payload.files) rmSync(join(file.path, '..'), { recursive: true, force: true });
  }

  return { card: sendCard, refresh, retire, note, review, sent, delete: remove, prompt, text, files } as unknown as Handlers;
}

/** Marks the answer as received by its asker, once. */
export function markReceived(ctx: Context, id: number): boolean {
  const done = ctx.store.run("UPDATE cards SET delivered_at=? WHERE id=? AND status='answered' AND delivered_at IS NULL", ctx.now(), id);
  if (done.changes) changed(ctx, id);
  return done.changes > 0;
}

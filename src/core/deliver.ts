/* Jobs that put things in the chat record each message Telegram confirmed, so a retry goes on from there. */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { closeCard, type Receipt } from './cards.ts';
import { changed, clock, label, loadCard, type Context, type LoadedCard } from './context.ts';
import { fieldWords, resolve } from './draft.ts';
import { drawingFolder, dropStaged } from './files.ts';
import { paginate, parts, richBlocks, rowsFor, type Block, type Layout, type Part } from './layout.ts';
import { actionsOf, type Answer, type FileRef, type Origin } from './model.ts';
import { owner } from './owner.ts';
import type { Failed, Handlers, Work } from './queue.ts';
import { errorText } from './redact.ts';
import { say, type CardRef } from './say.ts';
import { textBlocks } from './render/text.ts';
import { TelegramError, UploadWithdrawn, type Message, type RichBlock, type Upload } from './telegram.ts';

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

const cardMessages = (ctx: Context, id: number, version: number, role = 'card'): CardMessage[] =>
  ctx.store.all<CardMessage>('SELECT message_id, data FROM messages WHERE card_id=? AND version=? AND role=? ORDER BY message_id', id, version, role);

export function record(ctx: Context, chatId: number, messageId: number, role: string, data: object, card?: CardRef, origin?: Origin): void {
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
  // Nothing confirms that the answer arrived, so the note says only what was done with it.
  return card.delivered_at
    ? `${when} Sent back to ${tool} at ${clock(card.delivered_at)}.`
    : card.data.externalAnswer ? `${when} The confirmation from ${tool} appears below.` : `${when} ${tool} gets it when it checks question ${card.id}.`;
}

export function deliveryJobs(ctx: Context, active: (source: string) => boolean): Handlers {
  const folder = (id: number, version: number): string => drawingFolder(ctx.home, id, version);
  const dropDrawing = (id: number, version: number): void => rmSync(folder(id, version), { recursive: true, force: true });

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

  const uploadsFor = (card: LoadedCard, files: string[]): Record<string, Upload> =>
    Object.fromEntries(files.map((file) => [file, { path: join(folder(card.id, card.version), file), name: file, mime: 'image/png' }]));

  function cardAdmission(card: LoadedCard, work: Work): (() => boolean) | undefined {
    if (!card.data.externalAnswer) return undefined;
    return () => {
      const current = loadCard(ctx, card.id);
      return work.current() && current?.version === card.version && current.status !== 'closed';
    };
  }

  async function sendRich(card: LoadedCard, chat: number, layout: Layout, work: Work): Promise<void> {
    const groups = messagesOf(layout.blocks);
    const sent = new Set(cardMessages(ctx, card.id, card.version).map((m) => (JSON.parse(m.data) as Sent).part));
    for (const [part, blocks] of groups.entries()) {
      if (sent.has(part)) continue;
      if (!work.current()) return;
      const current = loadCard(ctx, card.id)!;
      const allowed = cardAdmission(card, work);
      if (allowed && !allowed()) throw new UploadWithdrawn();
      const last = part === groups.length - 1;
      const shown = richBlocks({ ...layout, blocks }, current.data, current.picks, card.id, current.status === 'open', {
        header: part ? label(current.data) : undefined,
        footer: last ? footer(ctx, current) : undefined,
      });
      const message = await work.telegram.call<Message>(
        'sendRichMessage',
        { chat_id: chat, rich_message: { blocks: shown, skip_entity_detection: true } },
        uploadsFor(card, pictureFiles(blocks)), undefined, allowed,
      );
      const data: Sent = { part, mode: 'rich', blocks: keepFileIds(blocks, photos(message.rich_message?.blocks ?? [])), last };
      if (work.current()) record(ctx, chat, message.message_id, 'card', data, card);
    }
  }

  async function sendParts(card: LoadedCard, chat: number, layout: Layout, work: Work): Promise<void> {
    const source = label(card.data);
    const list: Part[] = parts(layout, source);
    const sent = new Set(cardMessages(ctx, card.id, card.version).map((m) => (JSON.parse(m.data) as Sent).part));
    for (const [index, part] of list.entries()) {
      if (sent.has(index)) continue;
      if (!work.current()) return;
      const current = loadCard(ctx, card.id)!;
      const allowed = cardAdmission(card, work);
      if (allowed && !allowed()) throw new UploadWithdrawn();
      const keyboard = current.status === 'open' ? part.holds.flatMap((b) => rowsFor(b, current.data, current.picks, card.id, card.version, true)) : [];
      const markup = keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {};
      const message = part.picture
        ? await work.telegram.call<Message>(
            'sendPhoto',
            { chat_id: chat, caption: source, ...(part.picture.fileId ? { photo: part.picture.fileId } : {}), ...markup },
            part.picture.fileId ? {} : { photo: uploadsFor(card, [part.picture.file!])[part.picture.file!] }, undefined, allowed,
          )
        : await work.telegram.call<Message>('sendMessage', { chat_id: chat, text: part.text, link_preview_options: { is_disabled: true }, ...markup }, {}, undefined, allowed);
      const data: Sent = { part: index, mode: layout.mode, blocks: part.holds, last: index === list.length - 1 };
      if (work.current()) record(ctx, chat, message.message_id, 'card', data, card);
    }
  }

  /** Rich first; ordinary pictures if Telegram refuses it; text if it refuses those too. */
  async function sendCard({ id, version }: CardRef, work: Work): Promise<void> {
    const card = loadCard(ctx, id);
    const chat = owner(ctx.store)?.chatId;
    // What was drawn for a card that will not be sent has no further use.
    if (!card || !chat || card.version !== version || card.status === 'closed') return dropDrawing(id, version);
    let layout = await draw(card);
    for (;;) {
      // Parts sent in a form since refused are taken back first, so the card is never there twice.
      for (const m of cardMessages(ctx, id, version)) {
        if ((JSON.parse(m.data) as Sent).mode !== layout.mode) await remove(chat, m.message_id, work, () => edit(chat, m, card, false, undefined, work));
      }
      if (!work.current()) return;
      try {
        if (layout.mode === 'rich') await sendRich(card, chat, layout, work);
        else await sendParts(card, chat, layout, work);
        break;
      } catch (error) {
        if (error instanceof UploadWithdrawn) return dropDrawing(id, version);
        if (!(error instanceof TelegramError) || error.code !== 400 || layout.mode === 'text') throw error;
        ctx.log(`Telegram refused card ${id} as ${layout.mode}: ${errorText(error)}`);
        const next: Layout = layout.mode === 'rich' ? { ...layout, mode: 'pictures' } : { version, mode: 'text', blocks: textBlocks(card.data) };
        layout = next;
        keep(id, layout);
      }
    }
    if (!work.current()) return;
    dropDrawing(id, version);
    // Picks or an answer made while later parts were going out reach the earlier ones too.
    const now = loadCard(ctx, id)!;
    if (now.status !== 'open' || now.picks.rev > 0) await refresh({ id }, work);
  }

  const unchanged = (error: unknown): boolean =>
    error instanceof TelegramError && /not modified|message to edit not found|message can't be edited/.test(error.message);

  async function edit(chat: number, message: CardMessage, card: LoadedCard, open: boolean, note: string | undefined, work: Work): Promise<void> {
    const data = JSON.parse(message.data) as Sent;
    if (!work.current()) return;
    try {
      if (data.mode === 'rich' && !active(card.source)) {
        await work.telegram.call('editMessageText', { chat_id: chat, message_id: message.message_id, rich_message: { blocks: [{ type: 'paragraph', text: 'This connection is no longer enabled.' }] } });
      } else if (data.mode === 'rich') {
        const layout: Layout = { version: card.version, mode: 'rich', blocks: data.blocks };
        const shown = richBlocks(layout, card.data, card.picks, card.id, open, {
          header: data.part ? label(card.data) : undefined,
          footer: data.last ? note : undefined,
        });
        await work.telegram.call('editMessageText', {
          chat_id: chat,
          message_id: message.message_id,
          rich_message: { blocks: shown, skip_entity_detection: true },
        });
      } else {
        const keyboard = open ? data.blocks.flatMap((b) => rowsFor(b, card.data, card.picks, card.id, card.version, true)) : [];
        if (data.blocks.length) {
          await work.telegram.call('editMessageReplyMarkup', { chat_id: chat, message_id: message.message_id, reply_markup: { inline_keyboard: keyboard } });
        }
      }
    } catch (error) {
      if (!unchanged(error)) throw error;
    }
  }

  async function refresh({ id }: { id: number }, work: Work): Promise<void> {
    const card = loadCard(ctx, id);
    const chat = owner(ctx.store)?.chatId;
    if (!card || !chat) return;
    for (const message of cardMessages(ctx, id, card.version)) await edit(chat, message, card, active(card.source) && card.status === 'open', footer(ctx, card), work);
  }

  /** The old version of a revised card: no buttons, and a pointer to the new one. */
  async function retire({ id, version }: CardRef, work: Work): Promise<void> {
    const card = loadCard(ctx, id);
    const chat = owner(ctx.store)?.chatId;
    if (!card || !chat) return;
    const note = 'Replaced by a newer version below.';
    const noted = new Set(cardMessages(ctx, id, version, 'retired').map((m) => (JSON.parse(m.data) as { of: number }).of));
    for (const message of cardMessages(ctx, id, version)) {
      await edit(chat, message, { ...card, version }, false, note, work);
      if (!active(card.source) || (JSON.parse(message.data) as Sent).mode === 'rich' || noted.has(message.message_id) || !work.current()) continue;
      const sent = await reply(work, chat, `${label(card.data)}\n${note}`, message.message_id);
      if (work.current()) record(ctx, chat, sent, 'retired', { of: message.message_id }, { id, version });
    }
  }

  async function reply(work: Work, chat: number, text: string, to: number): Promise<number> {
    const message = await work.telegram.call<Message>('sendMessage', {
      chat_id: chat,
      text,
      reply_parameters: { message_id: to, allow_sending_without_reply: true },
    });
    return message.message_id;
  }

  /** A card closed elsewhere and shown as ordinary messages gets its note as one reply, since there is no footer to edit. */
  async function note({ id, text }: { id: number; text: string }, work: Work): Promise<void> {
    const card = loadCard(ctx, id);
    const chat = owner(ctx.store)?.chatId;
    if (!card || !chat) return;
    const first = cardMessages(ctx, id, card.version)[0];
    if (!first || (JSON.parse(first.data) as Sent).mode === 'rich') return;
    const [page] = paginate(`${label(card.data)}\n${text}`, label(card.data));
    const noted = cardMessages(ctx, id, card.version, 'closed')[0];
    if (noted) {
      await work.telegram.call('editMessageText', { chat_id: chat, message_id: noted.message_id, text: page }).catch((error) => {
        if (!unchanged(error)) throw error;
      });
      return;
    }
    const sent = await reply(work, chat, page, first.message_id);
    work.done(() => record(ctx, chat, sent, 'closed', {}, card));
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
    return { text, keyboard: [row] };
  }

  const reviewRows = (id: number, version?: number): { message_id: number; version: number }[] =>
    ctx.store
      .all<{ message_id: number; version: number }>("SELECT message_id, version FROM messages WHERE card_id=? AND role='review' ORDER BY message_id", id)
      .filter((row) => version === undefined || row.version === version);

  /**
   * Forgets a message only once it is deleted or already gone. One Telegram will not delete loses its
   * buttons through `disarm` and stops counting as part of the card, though a reply to it still reaches it.
   */
  async function remove(chat: number, messageId: number, work: Work, disarm: () => Promise<void>): Promise<void> {
    if (!work.current()) return;
    try {
      await work.telegram.call('deleteMessage', { chat_id: chat, message_id: messageId });
    } catch (error) {
      if (!(error instanceof TelegramError) || error.code !== 400) throw error;
      if (!/message to delete not found/.test(error.message)) {
        await disarm();
        ctx.store.run("UPDATE messages SET role='retired' WHERE chat_id=? AND message_id=?", chat, messageId);
        return;
      }
    }
    ctx.store.run('DELETE FROM messages WHERE chat_id=? AND message_id=?', chat, messageId);
  }

  async function unbutton(work: Work, chat: number, messageId: number): Promise<void> {
    if (!work.current()) return;
    try {
      await work.telegram.call('editMessageReplyMarkup', { chat_id: chat, message_id: messageId, reply_markup: { inline_keyboard: [] } });
    } catch (error) {
      if (!unchanged(error)) throw error;
    }
  }

  /**
   * Makes the review messages of one version of a card read `pages`: edited in place while their number holds, sent
   * afresh when it does not. The buttons sit under the last page, after everything they would send.
   */
  async function show(chat: number, card: CardRef, pages: string[], keyboard: object[][] | undefined, work: Work): Promise<void> {
    const markup = (i: number) => (keyboard && i === pages.length - 1 ? { reply_markup: { inline_keyboard: keyboard } } : {});
    let rows = reviewRows(card.id, card.version);
    if (rows.length === pages.length) {
      let gone = false;
      for (const [i, row] of rows.entries()) {
        if (!work.current()) return;
        try {
          await work.telegram.call('editMessageText', { chat_id: chat, message_id: row.message_id, text: pages[i], ...markup(i) });
        } catch (error) {
          if (!unchanged(error)) throw error;
          gone ||= !/not modified/.test((error as Error).message);
        }
      }
      if (!gone) return;
      rows = reviewRows(card.id, card.version);
    }
    for (const row of rows) await remove(chat, row.message_id, work, () => unbutton(work, chat, row.message_id));
    let to = cardMessages(ctx, card.id, card.version).at(-1)?.message_id;
    for (const [i, text] of pages.entries()) {
      if (!work.current()) return;
      const message = await work.telegram.call<Message>('sendMessage', {
        chat_id: chat,
        text,
        ...(to ? { reply_parameters: { message_id: to, allow_sending_without_reply: true } } : {}),
        ...markup(i),
      });
      if (work.current()) record(ctx, chat, message.message_id, 'review', {}, card);
      to = undefined;
    }
  }

  /** Brings the chat's review in line with the card: shown while one is open, gone when it is not. */
  async function review({ id }: { id: number }, work: Work): Promise<void> {
    const card = loadCard(ctx, id);
    const chat = owner(ctx.store)?.chatId;
    if (!card || !chat) return;
    const content = card.status === 'open' ? reviewText(card) : undefined;
    if (content) {
      await show(chat, card, paginate(content.text, label(card.data)), content.keyboard, work);
      return;
    }
    // Once answered, these messages are about to become the record of what was sent.
    if (card.status === 'answered') return;
    for (const row of reviewRows(id)) await remove(chat, row.message_id, work, () => unbutton(work, chat, row.message_id));
  }

  /**
   * The review turns into the record of what was sent. The job holds the words and the version, since
   * the card may be revised before they are shown.
   */
  async function sent({ id, version, source, text }: Receipt, work: Work): Promise<void> {
    const chat = owner(ctx.store)?.chatId;
    if (!chat) return;
    await show(chat, { id, version }, paginate(text, source), undefined, work);
    work.done(() => ctx.store.run("UPDATE messages SET role='receipt' WHERE card_id=? AND version=? AND role='review'", id, version));
  }

  async function prompt({ id, version, question }: { id: number; version: number; question: number }, work: Work): Promise<void> {
    const card = loadCard(ctx, id);
    const chat = owner(ctx.store)?.chatId;
    const q = card?.data.questions?.[question];
    if (!card || !q || !chat || card.version !== version || card.status !== 'open') return;
    const source = label(card.data);
    const voice = ctx.home.config().voice === 'local' ? 'an English voice message' : 'a voice message';
    const formats = q.kind === 'text' ? `A file or ${voice} works too.` : 'A file works too.';
    const pages = paginate(`${source}\nWrite your answer to question ${question + 1}: ${q.label}\nReply to this message. ${formats}`, source);
    const sent = cardMessages(ctx, id, version, 'prompt').filter((m) => (JSON.parse(m.data) as { job: number }).job === work.id).length;
    let to = sent ? undefined : cardMessages(ctx, id, version).at(-1)?.message_id;
    for (const [i, text] of pages.entries()) {
      if (i < sent) continue;
      if (!work.current()) return;
      const message = await work.telegram.call<Message>('sendMessage', {
        chat_id: chat,
        text,
        ...(i === pages.length - 1 ? { reply_markup: { force_reply: true, input_field_placeholder: 'Your answer' } } : {}),
        ...(to ? { reply_parameters: { message_id: to, allow_sending_without_reply: true } } : {}),
      });
      // A reply to any page answers the question.
      if (work.current()) record(ctx, chat, message.message_id, 'prompt', { question: q.name, job: work.id }, card);
      to = undefined;
    }
  }

  const under = (card: CardRef | undefined): number | undefined => card && cardMessages(ctx, card.id, card.version)[0]?.message_id;

  /** One message; longer text is queued as several of these, so a retry never repeats an earlier one. */
  async function text(payload: { text: string; bold?: number; replyTo?: number; origin?: Origin; card?: CardRef; first?: boolean; requireAnchor?: boolean }, work: Work): Promise<void> {
    const chat = owner(ctx.store)?.chatId;
    if (!chat) return;
    const anchor = payload.requireAnchor && payload.card && ctx.store.get<{ message_id: number }>(
      "SELECT message_id FROM messages WHERE chat_id=? AND card_id=? AND role='card' ORDER BY version DESC, message_id LIMIT 1",
      chat, payload.card.id,
    );
    if (payload.requireAnchor && !anchor) return;
    const to = anchor ? anchor.message_id : payload.replyTo ?? (payload.first ? under(payload.card) : undefined);
    const message = await work.telegram.call<Message>('sendMessage', {
      chat_id: chat,
      text: payload.text,
      link_preview_options: { is_disabled: true },
      ...(payload.bold ? { entities: [{ type: 'bold', offset: 0, length: payload.bold }] } : {}),
      ...(to ? { reply_parameters: { message_id: to, allow_sending_without_reply: !payload.requireAnchor } } : {}),
    });
    work.done(() => record(ctx, chat, message.message_id, payload.origin ? 'tool' : 'notice', {}, payload.card, payload.origin));
  }

  async function files(payload: { files: FileRef[]; originals?: string[]; caption: string; origin: Origin; card?: CardRef; pin?: { key?: string } }, work: Work): Promise<void> {
    const allowed = () => {
      if (!work.current()) return false;
      if (!payload.pin || !payload.card) return true;
      const card = loadCard(ctx, payload.card.id);
      return card?.status === 'open' && card.version === payload.card.version;
    };
    const discard = () => {
      work.done(() => {
        if (payload.pin?.key) ctx.store.setMeta(payload.pin.key, undefined);
      });
      dropStaged(payload.files);
    };
    if (payload.pin && !allowed()) return discard();
    const limit = work.telegram.sendLimit;
    const oversized = payload.files.flatMap((file, i) => file.size > limit ? [
      `${file.name} is ${(file.size / (1024 * 1024)).toFixed(1)} MB; the active limit is ${limit / (1024 * 1024)} MB.` +
      (payload.originals?.[i] ? ` It is on the computer running NudgeDeck, at ${payload.originals[i]}.` : ''),
    ] : []);
    if (oversized.length) throw new Error(oversized.join(' '));
    const chat = owner(ctx.store)?.chatId;
    if (!chat) return;
    const to = under(payload.card);
    const reply = to ? { reply_parameters: { message_id: to, allow_sending_without_reply: true } } : {};
    let messages: Message[];
    try {
      if (payload.files.length === 1) {
        const file = payload.files[0];
        const document = work.telegram.documentPath(file);
        messages = [
          await work.telegram.call<Message>(
            'sendDocument',
            // Without this Telegram may turn a video or GIF into something re-encoded.
            { chat_id: chat, caption: payload.caption, disable_content_type_detection: true, document, ...reply },
            document ? {} : { document: file }, undefined, payload.pin ? allowed : undefined,
          ),
        ];
      } else {
        const uploads: Record<string, FileRef> = {};
        messages = await work.telegram.call<Message[]>(
          'sendMediaGroup',
          {
            chat_id: chat,
            // Every file names its source; the last also carries the words, shown under the whole group.
            media: payload.files.map((file, i) => {
              const document = work.telegram.documentPath(file);
              if (!document) uploads[`f${i}`] = file;
              return {
                type: 'document',
                media: document ?? `attach://f${i}`,
                disable_content_type_detection: true,
                caption: i === payload.files.length - 1 ? payload.caption : label(payload),
              };
            }),
            ...reply,
          },
          uploads, undefined, payload.pin ? allowed : undefined,
        );
      }
    } catch (error) {
      if (error instanceof UploadWithdrawn) return discard();
      throw error;
    }
    work.done(() => {
      for (const message of messages) record(ctx, chat, message.message_id, 'tool', {}, payload.card, payload.origin);
    });
    dropStaged(payload.files);
  }

  return { card: sendCard, refresh, retire, note, review, sent, prompt, text, files } as unknown as Handlers;
}

/** What a job that will never succeed leaves behind: its asker and the owner both learn of it. */
export function deliveryFailed(ctx: Context, active: (source: string) => boolean): Failed {
  return (kind, payload: { id?: number; version?: number; origin?: Origin; name?: string; files?: FileRef[]; card?: CardRef; requireAnchor?: boolean; ownerSession?: number; ownerSource?: string }, reason) => {
    const card = payload.id === undefined || !['retire', 'refresh'].includes(kind) ? undefined : loadCard(ctx, payload.id);
    if (card && !active(card.source)) return;
    const ownerSession = card ? ctx.store.meta(`owner-extension:${card.source}`) : undefined;
    const scope = ownerSession === undefined
      ? { ownerSession: payload.ownerSession, ownerSource: payload.ownerSource, card: payload.card }
      : { ownerSession: Number(ownerSession), ownerSource: card?.source, card: { id: card!.id, version: card!.version } };
    // A failed job is never tried again, so the copies made for it can go.
    if (kind === 'files') dropStaged(payload.files!);
    if (kind === 'card') {
      rmSync(drawingFolder(ctx.home, payload.id!, payload.version!), { recursive: true, force: true });
      const card = loadCard(ctx, payload.id!);
      if (!card || card.version !== payload.version || card.status !== 'open') return;
      closeCard(ctx, card.id, `Telegram refused this question, so it did not reach the phone: ${reason}`);
      say(ctx, `Question ${card.id} from ${label(card.data)} could not be shown here and was closed. ${reason}`, scope);
    } else if (kind === 'text' || kind === 'files') {
      // A notice without a source is our own; reporting its failure could fail the same way for ever.
      if (payload.origin && !payload.requireAnchor) say(ctx, `Something from ${label({ origin: payload.origin })} could not be sent here. ${reason}`, scope);
    } else if (kind === 'download') {
      say(ctx, `What you sent could not be passed on. ${reason}`, scope);
    } else if (kind === 'command') {
      say(ctx, `/${payload.name} did not work. ${reason}`, scope);
    } else if (kind !== 'commands') {
      say(ctx, `Something here could not be updated. ${reason}`, scope);
    }
  };
}

/** Marks the answer as handed back to its asker, once. */
export function markReturned(ctx: Context, id: number): boolean {
  const done = ctx.store.run("UPDATE cards SET delivered_at=? WHERE id=? AND status='answered' AND delivered_at IS NULL", ctx.now(), id);
  if (done.changes) changed(ctx, id);
  return done.changes > 0;
}

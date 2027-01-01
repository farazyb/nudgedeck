/*
 * A local stand-in for the Bot API server, speaking the same requests and answers. The code under
 * test reaches it through its own `apiBase` setting, exactly as it would reach Telegram.
 */
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { Message, RichBlock, Update, User } from '../src/core/telegram.ts';

const SIZES = (JSON.parse(readFileSync(new URL('./fixtures/photo-sizes.json', import.meta.url), 'utf8')) as { photo: { width: number; height: number }[] }).photo;

const PRESS = (JSON.parse(readFileSync(new URL('./fixtures/rich-button-press.json', import.meta.url), 'utf8')) as { update: Update }).update.callback_query!;

export const TOKEN = '7204315566:AAHfakeFakeFakeFakeFakeFakeFake_0x1';
export const OWNER: User = { id: 1000001, first_name: 'Sam', is_bot: false };
export const STRANGER: User = { id: 2000002, first_name: 'Alex', is_bot: false };

export interface Call {
  method: string;
  /** Which bot asked: the number its token starts with, which is not secret. */
  bot: string;
  params: Record<string, any>;
  files: Record<string, { name: string; bytes: Buffer }>;
}

export class FakeTelegram {
  readonly calls: Call[] = [];
  /** Messages now in the owner's chat, as Telegram would show them. */
  readonly chat = new Map<number, Call & { id: number }>();
  url = '';
  private readonly server: Server;
  private readonly updates: Update[] = [];
  private readonly files = new Map<string, Buffer>();
  private readonly failures: { method: string; code: number; description: string; after: number }[] = [];
  private readonly held = new Map<string, Promise<void>>();
  /** The bots this stand-in answers for. */
  readonly tokens = new Set([TOKEN]);
  private nextMessage = 100;
  private nextUpdate = 5000;
  private nextFile = 1;
  private wake: (() => void)[] = [];

  private constructor() {
    this.server = createServer((request, response) => void this.handle(request, response));
  }

  /** A fixed port lets a service that outlives one stand-in find the next. */
  static async start(port = 0): Promise<FakeTelegram> {
    const fake = new FakeTelegram();
    await new Promise<void>((resolve) => fake.server.listen(port, '127.0.0.1', resolve));
    fake.url = `http://127.0.0.1:${(fake.server.address() as { port: number }).port}`;
    return fake;
  }

  async stop(): Promise<void> {
    this.wake.forEach((w) => w());
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  push(update: Omit<Update, 'update_id'>): void {
    this.updates.push({ update_id: this.nextUpdate++, ...update });
    this.wake.splice(0).forEach((w) => w());
  }

  /** A message someone types or sends to the bot; returns its id. */
  send(from: User, content: Partial<Message>, replyTo?: number): number {
    const message_id = this.nextMessage++;
    this.push({
      message: {
        message_id,
        date: Math.floor(Date.now() / 1000),
        from,
        chat: { id: from.id, type: 'private' },
        ...content,
        ...(replyTo ? { reply_to_message: { message_id: replyTo } } : {}),
      },
    });
    return message_id;
  }

  press(data: string, messageId: number, from: User = OWNER): void {
    const query = structuredClone(PRESS);
    Object.assign(query, { id: `q${this.nextUpdate}`, from, data });
    Object.assign(query.message!, { message_id: messageId, chat: { id: from.id, type: 'private' } });
    this.push({ callback_query: query });
  }

  /** Makes a file this bot can download, as if someone had sent it. */
  stored(bytes: Buffer): string {
    const id = `file-${this.nextFile++}`;
    this.files.set(id, bytes);
    return id;
  }

  /** Refuses one call to `method`, letting `after` of them through first. */
  fail(method: string, code: number, description: string, after = 0): void {
    this.failures.push({ method, code, description, after });
  }

  /** Keeps the answer to the next call of `method` back until the returned function is called. */
  hold(method: string): () => void {
    let release!: () => void;
    this.held.set(method, new Promise<void>((resolve) => (release = resolve)));
    return release;
  }

  sent(method: string): Call[] {
    return this.calls.filter((c) => c.method === method);
  }

  /** Every button now on screen, with the message holding it. */
  buttons(): { text: string; data: string; messageId: number }[] {
    const inRich = (blocks: any[]): any[] => blocks.flatMap((b) => (b.type === 'buttons' ? b.buttons : b.blocks ? inRich(b.blocks) : []));
    return [...this.chat.values()].flatMap((m) => {
      const list = m.params.rich_message ? inRich(m.params.rich_message.blocks) : (m.params.reply_markup?.inline_keyboard ?? []).flat();
      return list.map((b: any) => ({ text: b.text as string, data: b.callback_data as string, messageId: m.id }));
    });
  }

  button(text: string | RegExp): { text: string; data: string; messageId: number } {
    const found = this.buttons().filter((b) => (typeof text === 'string' ? b.text === text : text.test(b.text))).at(-1);
    if (!found) throw new Error(`no button ${text}; there are ${this.buttons().map((b) => b.text).join(' | ')}`);
    return found;
  }

  tap(text: string | RegExp): void {
    const { data, messageId } = this.button(text);
    this.press(data, messageId);
  }

  /** The words of the messages in the chat, newest last. */
  texts(): string[] {
    return [...this.chat.values()].map((m) => m.params.text ?? m.params.caption ?? '').filter(Boolean);
  }

  /** How long `until` waits; a test whose service draws with a real browser raises it. */
  patience = 15_000;

  async until(check: () => unknown, what = 'the expected call', milliseconds = this.patience): Promise<void> {
    const end = Date.now() + milliseconds;
    while (!check()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}; calls: ${this.calls.map((c) => c.method).join(', ')}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url!, this.url);
    const file = /^\/file\/bot([^/]+)\/(.+)$/.exec(url.pathname);
    if (file) {
      const bytes = this.tokens.has(file[1]) ? this.files.get(file[2]) : undefined;
      if (!bytes) return void response.writeHead(404).end();
      return void response.writeHead(200).end(bytes);
    }
    const [, token, method] = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname) ?? [];
    const answer = (code: number, body: object): void => {
      response.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    if (!this.tokens.has(token)) return answer(401, { ok: false, error_code: 401, description: 'Unauthorized' });
    const call: Call = { method, bot: token.split(':')[0], params: {}, files: {} };
    const type = request.headers['content-type'] ?? '';
    const web = new Request(url, { method: 'POST', headers: { 'content-type': type }, body: Readable.toWeb(request) as ReadableStream, duplex: 'half' } as RequestInit);
    if (type.startsWith('multipart/')) {
      for (const [key, value] of await web.formData()) {
        if (typeof value === 'string') call.params[key] = /^[[{]|^-?\d+$|^(true|false)$/.test(value) ? JSON.parse(value) : value;
        else call.files[key] = { name: value.name, bytes: Buffer.from(await value.arrayBuffer()) };
      }
    } else call.params = JSON.parse((await web.text()) || '{}');
    if (method !== 'getUpdates') this.calls.push(call);

    const held = this.held.get(method);
    this.held.delete(method);
    await held;
    const failure = this.failures.findIndex((f) => f.method === method);
    if (failure >= 0 && this.failures[failure].after-- <= 0) {
      const [{ code, description }] = this.failures.splice(failure, 1);
      return answer(code, { ok: false, error_code: code, description });
    }
    const result = await this.result(method, call);
    if (result === undefined) return answer(400, { ok: false, error_code: 400, description: `Bad Request: ${method} is not known` });
    answer(200, { ok: true, result });
  }

  private message(call: Call, extra: object = {}): object {
    const id = this.nextMessage++;
    this.chat.set(id, { ...call, id });
    return { message_id: id, date: 1798400000, chat: { id: OWNER.id, type: 'private' }, ...extra };
  }

  private photo(): { file_id: string; width: number; height: number }[] {
    const n = this.nextFile++;
    return SIZES.map((size, i) => ({ ...size, file_id: `photo-${n}-${i}` }));
  }

  private async result(method: string, call: Call): Promise<unknown> {
    const p = call.params;
    switch (method) {
      case 'getMe':
        return { id: 7204315566, is_bot: true, first_name: 'NudgeDeck', username: 'sams_nudge_bot' };
      case 'getWebhookInfo':
        return { url: '' };
      case 'getUpdates': {
        const pending = () => this.updates.filter((u) => u.update_id >= (p.offset ?? 0));
        if (!pending().length) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, Math.min((p.timeout ?? 0) * 1000, 200));
            this.wake.push(() => (clearTimeout(timer), resolve()));
          });
        }
        return pending();
      }
      case 'sendRichMessage': {
        const convert = (blocks: any[]): RichBlock[] =>
          blocks.map((b) => (b.type === 'photo' ? { type: 'photo', photo: this.photo() } : b.blocks ? { ...b, blocks: convert(b.blocks) } : b));
        return this.message(call, { rich_message: { blocks: convert(p.rich_message.blocks) } });
      }
      case 'sendMessage':
        return this.message(call, { text: p.text });
      case 'sendPhoto':
        return this.message(call, { photo: this.photo() });
      case 'sendDocument':
        return this.message(call, { document: { file_id: this.stored(call.files.document.bytes) } });
      case 'sendMediaGroup':
        return (p.media as object[]).map(() => this.message(call));
      case 'editMessageText':
      case 'editMessageReplyMarkup': {
        const shown = this.chat.get(p.message_id);
        if (!shown) return undefined;
        this.chat.set(p.message_id, { ...shown, params: { ...shown.params, reply_markup: undefined, ...p } });
        return { message_id: p.message_id };
      }
      case 'deleteMessage':
        this.chat.delete(p.message_id);
        return true;
      case 'getFile':
        return this.files.has(p.file_id) ? { file_id: p.file_id, file_path: p.file_id } : undefined;
      case 'logOut':
        return true;
      case 'answerCallbackQuery':
      case 'setMyCommands':
      case 'deleteMyCommands':
        return true;
      default:
        return undefined;
    }
  }
}

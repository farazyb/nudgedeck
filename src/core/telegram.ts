import { createHash } from 'node:crypto';
import { createWriteStream, openAsBlob } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { addSecret, redact } from './redact.ts';

export interface User {
  id: number;
  first_name?: string;
  username?: string;
  is_bot?: boolean;
}

export interface TgFile {
  file_id: string;
  file_name?: string;
  file_size?: number;
  mime_type?: string;
}

export interface Message {
  message_id: number;
  date: number;
  from?: User;
  chat: { id: number; type: string };
  text?: string;
  caption?: string;
  reply_to_message?: { message_id: number };
  media_group_id?: string;
  document?: TgFile;
  photo?: (TgFile & { width: number; height: number })[];
  video?: TgFile;
  audio?: TgFile;
  voice?: TgFile;
  video_note?: TgFile;
  animation?: TgFile;
  sticker?: TgFile & { emoji?: string };
  location?: { latitude: number; longitude: number };
  venue?: { title: string; address: string; location: { latitude: number; longitude: number } };
  contact?: { phone_number: string; first_name: string; last_name?: string };
  poll?: { question: string; options: { text: string }[] };
  dice?: { emoji: string; value: number };
  forward_origin?: {
    type: string;
    date: number;
    sender_user?: User;
    sender_user_name?: string;
    sender_chat?: { title?: string };
    chat?: { title?: string };
  };
  rich_message?: { blocks: RichBlock[] };
  [other: string]: unknown;
}

export interface RichBlock {
  type: string;
  photo?: { file_id: string; width: number; height: number }[];
  blocks?: RichBlock[];
}

export interface CallbackQuery {
  id: string;
  from: User;
  data?: string;
  message?: { message_id: number; chat: { id: number; type: string } };
}

export interface Update {
  update_id: number;
  message?: Message;
  edited_message?: Message;
  callback_query?: CallbackQuery;
}

export class TelegramError extends Error {
  readonly code: number;
  readonly retryAfter?: number;
  constructor(code: number, description: string, retryAfter?: number) {
    super(redact(`Telegram said: ${description}`));
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/** The request may or may not have reached Telegram. */
export class NetworkError extends Error {}

export interface Upload {
  path: string;
  name: string;
  mime?: string;
}

export class Telegram {
  private readonly read: () => string;
  private readonly base: string;

  /** A function is read on every call, so a replaced token takes effect without a restart. */
  constructor(token: string | (() => string), base = 'https://api.telegram.org') {
    this.read = typeof token === 'string' ? () => token : token;
    this.base = base.replace(/\/+$/, '');
  }

  private get token(): string {
    const token = this.read();
    addSecret(token);
    return token;
  }

  async call<T>(method: string, params: Record<string, unknown> = {}, uploads: Record<string, Upload> = {}, signal?: AbortSignal): Promise<T> {
    // Read before anything is awaited, so the token is the one in place when the caller decided to send.
    const url = `${this.base}/bot${this.token}/${method}`;
    let body: FormData | string;
    const headers: Record<string, string> = {};
    if (Object.keys(uploads).length === 0) {
      body = JSON.stringify(params);
      headers['content-type'] = 'application/json';
    } else {
      body = new FormData();
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) body.set(key, typeof value === 'string' ? value : JSON.stringify(value));
      }
      for (const [key, upload] of Object.entries(uploads)) {
        // A file-backed Blob streams from disk, so a large upload is not held in memory.
        const blob = await openAsBlob(upload.path, { type: upload.mime ?? 'application/octet-stream' });
        body.set(key, blob, upload.name);
      }
    }
    const answer = await this.fetch(url, { method: 'POST', headers, body, signal });
    let json: { ok: boolean; result?: T; description?: string; error_code?: number; parameters?: { retry_after?: number } };
    try {
      json = (await answer.json()) as typeof json;
    } catch {
      throw new NetworkError(`Telegram's answer to ${method} was unreadable (HTTP ${answer.status})`);
    }
    if (!json.ok) throw new TelegramError(json.error_code ?? answer.status, json.description ?? 'no reason given', json.parameters?.retry_after);
    return json.result as T;
  }

  /** Saves a file a person sent and returns its size and hash. */
  async download(filePath: string, target: string): Promise<{ size: number; sha256: string }> {
    const hash = createHash('sha256');
    let size = 0;
    const measure = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        hash.update(chunk);
        size += chunk.length;
        done(null, chunk);
      },
    });
    const answer = await this.fetch(`${this.base}/file/bot${this.token}/${filePath}`, {});
    if (!answer.ok || !answer.body) throw new TelegramError(answer.status, `the file could not be downloaded (HTTP ${answer.status})`);
    const source = Readable.fromWeb(answer.body as never);
    // Only a broken connection is worth another try; a full or unwritable disk is not.
    let broke = false;
    source.once('error', () => (broke = true));
    const sink = createWriteStream(target, { mode: 0o600 });
    let disk: Error | undefined;
    sink.once('error', (error) => (disk = error));
    try {
      await pipeline(source, measure, sink);
    } catch (error) {
      await rm(target, { force: true }).catch(() => {});
      if (broke && !disk) throw new NetworkError('the download broke off');
      throw disk ?? error;
    }
    return { size, sha256: hash.digest('hex') };
  }

  private async fetch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, init);
    } catch (error) {
      // The thrown error and its cause can name the request address, which holds the token.
      const code = (error as { cause?: { code?: string } }).cause?.code ?? (error as Error).name;
      throw new NetworkError(`Telegram could not be reached (${redact(String(code))})`);
    }
  }
}

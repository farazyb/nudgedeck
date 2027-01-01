import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream, openAsBlob } from 'node:fs';
import { open, realpath, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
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

const MB = 1024 * 1024;
export const CLOUD_SEND_LIMIT = 50 * MB;
export const CLOUD_RECEIVE_LIMIT = 20 * MB;
export const LOCAL_SEND_LIMIT = 2000 * MB;

/** A queued upload lost its local authorization before a request began. */
export class UploadWithdrawn extends Error {}

export class Telegram {
  private readonly token: string;
  private readonly base: string;
  private readonly localDirectory?: string;

  /**
   * One client speaks for one bot. Chat ids, update offsets and file paths mean nothing to another,
   * so work keeps the client it took along with them.
   */
  constructor(token: string, base = 'https://api.telegram.org', localDirectory?: string) {
    addSecret(token);
    this.token = token;
    this.localDirectory = localDirectory;
    this.base = base.replace(/\/+$/, '');
  }

  get localMode(): boolean { return this.localDirectory !== undefined; }
  get sendLimit(): number { return this.localDirectory ? LOCAL_SEND_LIMIT : CLOUD_SEND_LIMIT; }
  get receiveLimit(): number { return this.localDirectory ? Infinity : CLOUD_RECEIVE_LIMIT; }

  /** In local mode TDLib streams the staged document from disk under its real name. */
  documentPath(file: Upload): string | undefined {
    return this.localDirectory ? pathToFileURL(file.path).href : undefined;
  }

  async call<T>(method: string, params: Record<string, unknown> = {}, uploads: Record<string, Upload> = {}, signal?: AbortSignal, allowed?: () => boolean): Promise<T> {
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
    if (allowed && !allowed()) throw new UploadWithdrawn();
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
  async download(filePath: string, target: string, expected?: number): Promise<{ size: number; sha256: string }> {
    const hash = createHash('sha256');
    const limit = this.receiveLimit;
    let size = 0;
    const measure = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        hash.update(chunk);
        size += chunk.length;
        done(size > limit ? new Error(`The file is over the ${limit / MB} MB download limit.`) : null, chunk);
      },
    });
    let source: Readable;
    let remote = false;
    if (this.localDirectory && isAbsolute(filePath)) {
      const root = await realpath(this.localDirectory);
      const path = await realpath(filePath);
      if (!path.startsWith(root + sep)) throw new Error('The local Bot API returned a file outside its own folder.');
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      if (!(await file.stat()).isFile()) {
        await file.close();
        throw new Error('The local Bot API did not return a regular file.');
      }
      source = file.createReadStream();
    } else {
      const parts = filePath.split('/');
      if (parts.some((part) => !part || part === '.' || part === '..')) throw new Error('Telegram returned an invalid file path.');
      const answer = await this.fetch(`${this.base}/file/bot${this.token}/${parts.map(encodeURIComponent).join('/')}`, {});
      if (!answer.ok || !answer.body) throw new TelegramError(answer.status, `the file could not be downloaded (HTTP ${answer.status})`);
      source = Readable.fromWeb(answer.body as never);
      remote = true;
    }
    const partial = join(dirname(target), `.nudgedeck-${randomUUID()}.part`);
    // Watch upstream errors before pipeline tears both ends down. Only a broken network stream retries.
    let broke = false;
    let other: Error | undefined;
    source.once('error', () => { if (!other) broke = true; });
    measure.once('error', (error) => { if (!broke) other = error; });
    const sink = createWriteStream(partial, { mode: 0o600, flags: 'wx' });
    sink.once('error', (error) => { if (!broke) other = error; });
    try {
      await pipeline(source, measure, sink);
      if (expected !== undefined && size !== expected) throw new NetworkError('the file arrived incomplete');
      await rename(partial, target);
    } catch (error) {
      if (remote && broke && !other) throw new NetworkError('the download broke off');
      throw error;
    } finally {
      await rm(partial, { force: true });
    }
    return { size, sha256: hash.digest('hex') };
  }

  private async fetch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, { ...init, redirect: 'error' });
    } catch (error) {
      // The thrown error and its cause can name the request address, which holds the token.
      const code = (error as { cause?: { code?: string } }).cause?.code ?? (error as Error).name;
      throw new NetworkError(`Telegram could not be reached (${redact(String(code))})`);
    }
  }
}

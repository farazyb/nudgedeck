import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createPrivate, privateDir, readIfPresent, writePrivate } from './paths.ts';
import { addSecret } from './redact.ts';

export interface Config {
  port: number;
  theme: 'light' | 'dark';
  /** A Chromium-family browser to draw cards with; found automatically when unset. */
  browserPath?: string;
  /** Where the Bot API is served. Tests point it at a local stand-in. */
  apiBase: string;
  localApi?: boolean;
  localApiBinary?: string;
}

export const DEFAULT_CONFIG: Config = { port: 47821, theme: 'light', apiBase: 'https://api.telegram.org' };

export function readConfig(dir: string): Config {
  const text = readIfPresent(join(dir, 'config.json'));
  return { ...DEFAULT_CONFIG, ...(text ? (JSON.parse(text) as Partial<Config>) : {}) };
}

/** The name a tool connects under. It is what the chat shows and what decides which questions it may read. */
export const TOOL_NAME = /^[A-Za-z0-9][\w.-]{0,39}$/;

/** Another process of this copy is listening to the bot. */
export class AlreadyRunning extends Error {
  constructor() {
    super('NudgeDeck is already running.');
  }
}

export class Home {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = privateDir(dir);
  }

  get database(): string {
    return join(this.dir, 'state.db');
  }
  get received(): string {
    return privateDir(join(this.dir, 'received'));
  }
  get outgoing(): string {
    return privateDir(join(this.dir, 'outgoing'));
  }
  get pictures(): string {
    return privateDir(join(this.dir, 'pictures'));
  }
  get browsers(): string {
    return privateDir(join(this.dir, 'browser'));
  }

  config(): Config {
    return readConfig(this.dir);
  }

  /** Setup always saves settings, right after the look question. */
  configured(): boolean {
    return readIfPresent(join(this.dir, 'config.json')) !== undefined;
  }

  saveConfig(changes: Partial<Config>): Config {
    const next = { ...this.config(), ...changes };
    writePrivate(join(this.dir, 'config.json'), `${JSON.stringify(next, null, 2)}\n`);
    return next;
  }

  localCredentials(): { id: string; hash: string } | undefined {
    const text = readIfPresent(join(this.dir, 'telegram-api-credentials'));
    if (!text) return undefined;
    const credentials = JSON.parse(text) as { id: string; hash: string };
    addSecret(credentials.id);
    addSecret(credentials.hash);
    return credentials;
  }

  saveLocalCredentials(id: string, hash: string): void {
    if (!/^[1-9]\d{0,9}$/.test(id) || Number(id) > 2147483647 || !/^[0-9a-f]{32}$/i.test(hash)) {
      throw new Error('Enter the numeric api_id and the 32-character api_hash from Telegram.');
    }
    addSecret(id);
    addSecret(hash);
    writePrivate(join(this.dir, 'telegram-api-credentials'), JSON.stringify({ id, hash }));
  }

  usesLocalApi(): boolean {
    return readIfPresent(join(this.dir, 'telegram-local-active')) !== undefined;
  }

  markLocalApi(active: boolean): void {
    const path = join(this.dir, 'telegram-local-active');
    if (active) writePrivate(path, 'local\n');
    else rmSync(path, { force: true });
  }

  token(): string | undefined {
    const token = readIfPresent(join(this.dir, 'token'))?.trim();
    if (token) addSecret(token);
    return token || undefined;
  }

  saveToken(token: string): void {
    addSecret(token);
    writePrivate(join(this.dir, 'token'), `${token}\n`);
  }

  forgetToken(): void {
    rmSync(join(this.dir, 'token'), { force: true });
  }

  /**
   * The local socket for this copy's own commands. It sits in the private folder, so no other user
   * can take its place and receive what is sent to it, as they could on a port.
   */
  get socket(): string {
    const path = join(this.dir, 'service.sock');
    // Longer socket names are cut short by the system, without saying so.
    if (Buffer.byteLength(path) > 100) throw new Error(`${this.dir} is too long a path for NudgeDeck. Set NUDGEDECK_HOME to a shorter one.`);
    return path;
  }

  /** Held by whoever listens to the bot, since Telegram allows one. The system frees it if the process dies. */
  lock(): () => void {
    const path = join(this.dir, 'service.lock');
    const db = new DatabaseSync(path);
    try {
      db.exec('BEGIN EXCLUSIVE');
    } catch {
      db.close();
      throw new AlreadyRunning();
    }
    return () => db.close();
  }

  private secret(): string {
    const path = join(this.dir, 'keys.json');
    // Read back after creating: two first calls at once must both use the one that was kept.
    if (!readIfPresent(path)) createPrivate(path, JSON.stringify({ install: randomBytes(32).toString('base64url') }));
    const { install } = JSON.parse(readIfPresent(path)!) as { install: string };
    addSecret(install);
    return install;
  }

  /** A key that says which tool holds it: the name, signed with this copy's secret. */
  toolKey(tool: string): string {
    if (!TOOL_NAME.test(tool)) throw new Error('A tool name is up to 40 letters, digits, dots, dashes or underscores.');
    const key = this.signed(tool);
    addSecret(key);
    return key;
  }

  private signed(tool: string): string {
    return `${tool}.${createHmac('sha256', this.secret()).update(tool).digest('base64url')}`;
  }

  /** The tool a key was made for, or nothing when the key is not one of this copy's. */
  toolOf(key: string): string | undefined {
    const tool = key.slice(0, Math.max(0, key.lastIndexOf('.')));
    if (!TOOL_NAME.test(tool)) return undefined;
    const expected = Buffer.from(this.signed(tool));
    const given = Buffer.from(key);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
    // Only a key that proved true is remembered for redaction: anyone on this computer can offer others.
    addSecret(key);
    return tool;
  }
}

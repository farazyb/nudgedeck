import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { privateDir, readIfPresent, writePrivate } from './paths.ts';
import { addSecret } from './redact.ts';

export interface Config {
  port: number;
  theme: 'light' | 'dark';
  /** A Chromium-family browser to draw cards with; found automatically when unset. */
  browserPath?: string;
  /** Where the Bot API is served. Tests point it at a local stand-in. */
  apiBase: string;
}

export const DEFAULT_CONFIG: Config = { port: 47821, theme: 'light', apiBase: 'https://api.telegram.org' };

/** `install` lets a tool ask and collect; `admin` changes who owns the bot, so it is never given to tools. */
export interface Keys {
  install: string;
  admin: string;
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
    const text = readIfPresent(join(this.dir, 'config.json'));
    return { ...DEFAULT_CONFIG, ...(text ? (JSON.parse(text) as Partial<Config>) : {}) };
  }

  saveConfig(changes: Partial<Config>): Config {
    const next = { ...this.config(), ...changes };
    writePrivate(join(this.dir, 'config.json'), `${JSON.stringify(next, null, 2)}\n`);
    return next;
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

  keys(): Keys {
    const path = join(this.dir, 'keys.json');
    let text = readIfPresent(path);
    if (!text) {
      text = JSON.stringify({ install: randomBytes(32).toString('base64url'), admin: randomBytes(32).toString('base64url') });
      writePrivate(path, text);
    }
    const keys = JSON.parse(text) as Keys;
    addSecret(keys.install);
    addSecret(keys.admin);
    return keys;
  }
}

import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { AlreadyRunning, type Home } from '../core/config.ts';
import type { Renderer } from '../core/context.ts';
import { Core } from '../core/core.ts';
import type { Extension } from '../core/extension.ts';
import { serve } from '../core/http.ts';
import { say } from '../core/say.ts';
import { botApi, type BotApi } from './local-api.ts';
import { owner } from '../core/owner.ts';
import { stderrLog, type Log } from '../core/redact.ts';
import { BrowserRenderer } from '../core/render/renderer.ts';
import { nativeHooks } from '../hooks/service.ts';
import { configuredBridge } from '../infinitary/setup.ts';
import type { Transcribe } from '../core/inbound.ts';
import { localSpeech } from '../voice/local.ts';
import { mcpExtension } from '../mcp/http.ts';

const PACKAGE = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string; private?: boolean };
export const VERSION = PACKAGE.version;
/** False until the name on npm is this project's, so nothing installs someone else's package under it. */
export const PUBLISHED = PACKAGE.private !== true;

export interface ServiceOptions {
  renderer?: Renderer;
  hookWaitMs?: number;
  transcribe?: Transcribe;
  log?: Log;
  extensions?: Extension[];
  pollSeconds?: number;
  /** How long a request to the local address may take to arrive, in milliseconds. */
  uploadMs?: number;
  now?: () => number;
}

export interface Service {
  core: Core;
  port: number;
  close(): Promise<void>;
}

export async function startService(home: Home, options: ServiceOptions = {}): Promise<Service> {
  const log = options.log ?? stderrLog;
  // Before anything touches Telegram or the queue, so two copies never work at once.
  const release = home.lock();
  let core: Core | undefined;
  let api: BotApi | undefined;
  let http: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    api = await botApi(home, log);
    const activeApi = api;
    const bridge = await configuredBridge(home);
    core = new Core({
      home,
      connect: api.connect,
      renderer: options.renderer ?? new BrowserRenderer(home),
      extensions: [mcpExtension(VERSION), nativeHooks(options.hookWaitMs), ...(bridge ? [bridge] : []), ...(options.extensions ?? [])],
      log,
      transcribe: options.transcribe ?? localSpeech(home),
      pollSeconds: options.pollSeconds,
      now: options.now,
    });
    const running = core;
    const port = home.config().port;
    const listening = await serve({
      port,
      socket: home.socket,
      toolOf: (key) => home.toolOf(key),
      routes: running.routes,
      uploadMs: options.uploadMs,
      status: () => ({ version: VERSION, pid: process.pid, ready: running.ready, owner: owner(running.ctx.store)?.name }),
      log,
    }).catch((error) => {
      throw (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
        ? new Error(`Another program uses port ${port}. Set a different "port" in ${home.dir}/config.json.`)
        : error;
    });
    http = listening;
    if (api.notice && running.ready) say(running.ctx, api.notice);
    await running.start();
    return {
      core: running,
      port: listening.port,
      async close() {
        // Waiting calls are told first, then no new ones are taken, and only then does the state close.
        running.quit();
        await listening.close();
        try {
          await running.stop();
        } finally {
          await activeApi.stop();
          release();
        }
      },
    };
  } catch (error) {
    // Whatever had started is stopped again, in the order a running service stops.
    core?.quit();
    await http?.close();
    try {
      await core?.stop();
    } finally {
      await api?.stop();
      release();
    }
    throw error;
  }
}

/** Starts the service unless another process of this copy already listens to the bot. */
export async function startIfAlone(home: Home, options: ServiceOptions = {}): Promise<Service | undefined> {
  try {
    return await startService(home, options);
  } catch (error) {
    if (error instanceof AlreadyRunning) return undefined;
    throw error;
  }
}

export interface Status {
  version: string;
  pid: number;
  ready: boolean;
  owner?: string;
}

/** The running service's own account of itself, or nothing when it does not answer. */
export function serviceStatus(home: Home): Promise<Status | undefined> {
  return new Promise((resolve) => {
    const sent = request({ socketPath: home.socket, path: '/status', signal: AbortSignal.timeout(2000) }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => (text += chunk));
      response.on('end', () => resolve(response.statusCode === 200 ? (JSON.parse(text) as Status) : undefined));
    });
    sent.on('error', () => resolve(undefined));
    sent.end();
  });
}

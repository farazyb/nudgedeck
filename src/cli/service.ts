/* The long-running service: the core, the MCP tools and the local address. */
import { readFileSync } from 'node:fs';
import type { Home } from '../core/config.ts';
import type { Renderer } from '../core/context.ts';
import { Core } from '../core/core.ts';
import type { Extension } from '../core/extension.ts';
import { reply, serve } from '../core/http.ts';
import { owner } from '../core/owner.ts';
import { stderrLog, type Log } from '../core/redact.ts';
import { BrowserRenderer } from '../core/render/renderer.ts';
import { mcpExtension } from '../mcp/http.ts';

export const VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

export interface ServiceOptions {
  renderer?: Renderer;
  log?: Log;
  extensions?: Extension[];
  pollSeconds?: number;
}

export async function startService(home: Home, options: ServiceOptions = {}): Promise<{ core: Core; port: number; close(): Promise<void> }> {
  const log = options.log ?? stderrLog;
  const keys = home.keys();
  const core = new Core({
    home,
    renderer: options.renderer ?? new BrowserRenderer(home),
    extensions: [mcpExtension(VERSION, keys.install), ...(options.extensions ?? [])],
    log,
    pollSeconds: options.pollSeconds,
  });
  const admin = new Map([
    [
      '/admin/status',
      (_: unknown, response: Parameters<typeof reply>[0]) =>
        reply(response, { version: VERSION, pid: process.pid, ready: core.ready, owner: owner(core.ctx.store)?.name }),
    ],
  ]);
  // The address is taken first, so a second copy stops before it touches Telegram.
  const http = await serve({ port: home.config().port, keys, routes: core.routes, admin, log }).catch(async (error) => {
    core.ctx.store.close();
    throw (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
      ? new Error(`Port ${home.config().port} is taken. NudgeDeck may already be running.`)
      : error;
  });
  await core.start();
  return {
    core,
    port: (http.server.address() as { port: number }).port,
    async close() {
      await core.stop();
      await http.close();
    },
  };
}

export interface Status {
  version: string;
  pid: number;
  ready: boolean;
  owner?: string;
}

/** The running service's own account of itself, or nothing when it is not running. */
export async function serviceStatus(home: Home): Promise<Status | undefined> {
  try {
    const answer = await fetch(`http://127.0.0.1:${home.config().port}/admin/status`, {
      headers: { authorization: `Bearer ${home.keys().admin}` },
      signal: AbortSignal.timeout(2000),
    });
    return answer.ok ? ((await answer.json()) as Status) : undefined;
  } catch {
    return undefined;
  }
}

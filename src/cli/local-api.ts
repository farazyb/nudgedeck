import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { botId } from '../core/account.ts';
import type { Home } from '../core/config.ts';
import { privateDir } from '../core/paths.ts';
import type { Log } from '../core/redact.ts';
import { Store } from '../core/store.ts';
import { Telegram } from '../core/telegram.ts';

const loopback = '127.0.0.1';

async function freePort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, () => {
      const port = (server.address() as { port: number }).port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function launch(home: Home, credentials: NonNullable<ReturnType<Home['localCredentials']>>, id: string) {
  const port = await freePort();
  const directory = privateDir(resolve(home.dir, 'telegram-server'));
  const files = privateDir(join(directory, 'files'));
  const temp = privateDir(join(directory, 'temp'));
  const base = `http://${loopback}:${port}`;
  const child = spawn(home.config().localApiBinary ?? 'telegram-bot-api', [
    '--local', `--http-ip-address=${loopback}`, `--http-port=${port}`, '--http-stat-port=0', `--filter=${id}/10000000000000000`,
    `--dir=${directory}`, `--files-dir=${files}`, `--temp-dir=${temp}`, '--verbosity=0', '--memory-verbosity=0',
  ], {
    cwd: directory,
    env: { PATH: process.env.PATH, TELEGRAM_API_ID: credentials.id, TELEGRAM_API_HASH: credentials.hash },
    stdio: 'ignore',
  });
  let exited = false;
  const closed = new Promise<void>((resolve) => child.once('close', () => { exited = true; resolve(); }));
  // Avoid surfacing child diagnostics: upstream can include credentials or bot paths.
  child.on('error', () => { exited = true; });
  async function stop(): Promise<void> {
    if (!exited) child.kill('SIGTERM');
    const kill = setTimeout(() => { if (!exited) child.kill('SIGKILL'); }, 5000);
    try { await closed; } finally { clearTimeout(kill); }
    // These are TDLib's disposable files, not its database or NudgeDeck's delivered copies.
    await rm(files, { recursive: true, force: true });
    await rm(temp, { recursive: true, force: true });
  }
  try {
    const deadline = Date.now() + 5000;
    while (!exited && Date.now() < deadline) {
      const reply = await fetch(`${base}/`, { redirect: 'error', signal: AbortSignal.timeout(250) }).catch(() => undefined);
      if (reply) {
        const body = await reply.json().catch(() => undefined) as { ok?: boolean; error_code?: number } | undefined;
        if (body?.ok === false && body.error_code === 404 && !exited) return { base, directory: files, stop };
      }
      await delay(50);
    }
    throw new Error('Telegram’s local Bot API server did not start. Check that telegram-bot-api is installed and can run.');
  } catch (error) {
    await stop();
    throw error;
  }
}

export interface BotApi {
  connect(token?: string): Telegram;
  mode: 'cloud' | 'local';
  notice?: string;
  stop(): Promise<void>;
}

function resetOffset(home: Home, key: string): void {
  const store = new Store(home.database);
  try { store.setMeta(key, undefined); } finally { store.close(); }
}

/** Called under the service lock, before polling or running jobs on either endpoint. */
export async function botApi(home: Home, log: Log): Promise<BotApi> {
  const cfg = home.config();
  const cloud: BotApi = { connect: (token = home.token() ?? '') => new Telegram(token, cfg.apiBase), mode: 'cloud', async stop() {} };
  const token = home.token();
  const moved = home.usesLocalApi();
  if (!moved && (!token || !cfg.localApi)) return cloud;
  if (!token) throw new Error('The saved bot token is needed to move the bot back from the local Bot API.');
  const credentials = home.localCredentials();
  const local = await (credentials ? launch(home, credentials, botId(token)) : Promise.reject(new Error('Local Bot API credentials are missing.'))).catch((error: unknown) => {
    if (moved) throw new Error('The local Bot API could not start. The bot is still assigned to it, so NudgeDeck will not start cloud polling. Restore the local server and restart.');
    const notice = `The local Bot API could not start. NudgeDeck is using Telegram’s cloud limits. ${error instanceof Error ? error.message : ''}`.trim();
    log(notice);
    return { ...cloud, notice };
  });
  if ('mode' in local) return local;
  const connect = (value = home.token() ?? '') => new Telegram(value, local.base, local.directory);
  try {
    const signal = () => AbortSignal.timeout(15_000);
    if (cfg.localApi) {
      if (!moved) {
        await cloud.connect(token).call('logOut', {}, {}, signal());
        // Record this before any request can log the bot in locally, including after a crash.
        resetOffset(home, `offset:local:${botId(token)}`);
        home.markLocalApi(true);
      }
      await connect(token).call('getMe', {}, {}, signal());
      return { mode: 'local', connect, stop: local.stop };
    }
    await connect(token).call('logOut', {}, {}, signal());
    resetOffset(home, `offset:${botId(token)}`);
    home.markLocalApi(false);
    await local.stop();
    return cloud;
  } catch (error) {
    await local.stop();
    throw error;
  }
}

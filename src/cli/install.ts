/* What the installed package does to itself: update, and remove everything it made. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { disconnect } from '../core/account.ts';
import { AlreadyRunning, type Home } from '../core/config.ts';
import { Store } from '../core/store.ts';
import { findTool, installClaude, removeClaude, removeCodex } from '../hooks/setup.ts';
import { autostarts, installAutostart, removeAutostart } from './autostart.ts';
import type { Prompt } from './prompt.ts';
import { serviceStatus } from './service.ts';

/** Where new versions come from. NudgeDeck is not on npm, where anyone could take its name. */
const RELEASES = 'https://github.com/farazyb/nudgedeck/releases';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** The installed command, which keeps Node's warnings about SQLite out of sight. */
const BIN = join(ROOT, 'dist', 'cli', 'bin.js');

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The npm prefix this copy is installed under, or nothing when it runs from a folder. */
export function installedPrefix(root = ROOT): string | undefined {
  const modules = dirname(root);
  const lib = dirname(modules);
  return basename(root) === 'nudgedeck' && basename(modules) === 'node_modules' && basename(lib) === 'lib' ? dirname(lib) : undefined;
}

/** The npm that came with this Node, so a computer with several does not mix them. */
function npm(): string {
  const beside = join(dirname(process.execPath), 'npm');
  return existsSync(beside) ? beside : 'npm';
}

export function newer(candidate: string, current: string): boolean {
  const parts = (version: string): number[] => version.split('-')[0].split('.').map(Number);
  const [a, b] = [parts(candidate), parts(current)];
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return !candidate.includes('-') && current.includes('-');
}

export function launchAtLogin(home: Home): void {
  installAutostart({ node: process.execPath, main: BIN, home: process.env.NUDGEDECK_HOME, log: join(home.dir, 'service.log') });
}

/** What runs: nothing, a service started after `since`, or an older one, which may not have read what changed before then. */
export async function runs(home: Home, since: number): Promise<'nothing' | 'new' | 'older'> {
  const status = await serviceStatus(home);
  if (!status) return 'nothing';
  // Version 0.1.0 does not say when it started.
  return (status.started ?? 0) >= since ? 'new' : 'older';
}

/**
 * Waits for the service started after `since`. An older one started by hand keeps the bot, and its
 * old settings and version, until the person stops it; `older` tells them.
 */
export async function takesOver(home: Home, since: number, older: () => void, stopped: () => boolean): ReturnType<typeof runs> {
  const limit = Date.now() + 10 * 60_000;
  let told = false;
  for (let end = Date.now() + 15_000; Date.now() < end && !stopped(); await sleep(250)) {
    const now = await runs(home, since);
    if (now === 'new') return now;
    if (now === 'nothing') continue;
    if (!told) older();
    told = true;
    // Once it stops, the system may take ten seconds to try the new one again.
    end = Math.min(limit, Date.now() + 30_000);
  }
  return runs(home, since);
}

export const STOP_OLDER = 'Stop it: press Ctrl+C where "nudgedeck start" runs.';

export const WHY_NOT_STARTED = process.platform === 'darwin'
  ? 'Look at service.log in NudgeDeck’s folder, or run "nudgedeck start" to see why.'
  : 'Run "journalctl --user -u nudgedeck" to see why.';

type Run = (file: string, args: string[], options: { stdio: 'inherit' }) => unknown;
type Get = (url: string, options: RequestInit) => Promise<Response>;

const OFFLINE = 'NudgeDeck could not reach its releases on GitHub. Check your connection and try again.';

async function ask(get: Get, url: string, options: RequestInit = {}): Promise<Response> {
  try {
    return await get(url, { ...options, signal: AbortSignal.timeout(60_000) });
  } catch {
    throw new Error(OFFLINE);
  }
}

async function download(get: Get, url: string): Promise<Buffer> {
  const response = await ask(get, url);
  if (!response.ok) throw new Error(OFFLINE);
  return Buffer.from(await response.arrayBuffer());
}

export async function update(version: string, say: (text: string) => void, prefix = installedPrefix(), run: Run = execFileSync, get: Get = fetch): Promise<void> {
  if (!prefix) return say(`This copy runs from ${ROOT}, not from an npm install. Update that folder instead.`);
  // GitHub sends "latest" on to the newest release's own page, whose address ends in its version.
  const latest = await ask(get, `${RELEASES}/latest`, { redirect: 'manual' });
  const next = /\/releases\/tag\/v(\d+\.\d+\.\d+)$/.exec(latest.headers.get('location') ?? '')?.[1];
  if (!next) throw new Error(OFFLINE);
  if (!newer(next, version)) return say(`NudgeDeck ${version} is the newest version.`);
  const name = `nudgedeck-${next}.tgz`;
  const sums = (await download(get, `${RELEASES}/download/v${next}/SHA256SUMS`)).toString();
  const bytes = await download(get, `${RELEASES}/download/v${next}/${name}`);
  const expected = sums.split('\n').map((line) => line.trim().split(/\s+\*?/)).find(([, file]) => file === name)?.[0];
  if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error(`The download of NudgeDeck ${next} does not match its checksum. Nothing was changed.`);
  const folder = mkdtempSync(join(tmpdir(), 'nudgedeck-update-'));
  try {
    writeFileSync(join(folder, name), bytes);
    run(npm(), ['install', '--global', '--prefix', prefix, join(folder, name)], { stdio: 'inherit' });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  // The rest runs as the new version, from the files just installed.
  run(process.execPath, [BIN, 'after-update'], { stdio: 'inherit' });
}

/** Brings what setup made up to the version now installed. */
export async function afterUpdate(home: Home, version: string, say: (text: string) => void): Promise<void> {
  const claude = findTool('claude-code');
  if (claude && existsSync(join(home.dir, 'claude-marketplace'))) {
    try {
      installClaude(home, join(home.dir, 'claude-launch'), claude);
      execFileSync(claude, ['plugin', 'update', 'nudgedeck@nudgedeck-local', '--scope', 'user'], { stdio: 'ignore', timeout: 30_000 });
      say('The Claude Code plugin is updated. Start a new Claude Code session to use it.');
    } catch {
      say('The Claude Code plugin was not updated. Run "nudgedeck setup" to install it again.');
    }
  }
  if (autostarts(home.dir)) {
    const since = Date.now();
    launchAtLogin(home);
    const older = `NudgeDeck ${version} is installed, but an older copy still runs. ${STOP_OLDER} The new one then starts by itself.`;
    const now = await takesOver(home, since, () => say(`${older}\nWaiting for it to stop…`), () => false);
    if (now === 'new') say(`NudgeDeck ${version} is running.`);
    else say(now === 'older' ? older : `NudgeDeck ${version} did not start. ${WHY_NOT_STARTED}`);
  } else if (await serviceStatus(home)) {
    say(`NudgeDeck ${version} is installed, but an older copy still runs. ${STOP_OLDER} Then run "nudgedeck start" again.`);
  } else {
    say(`NudgeDeck ${version} is installed.`);
  }
}

/** Everything NudgeDeck writes in its folder. A folder someone pointed it at may hold more, which stays. */
const OWN = [
  'state.db', 'state.db-wal', 'state.db-shm', 'state.db-journal', 'service.lock', 'service.lock-journal', 'service.sock', 'service.log',
  'config.json', 'keys.json', 'token', 'telegram-api-credentials', 'telegram-local-active', 'infinitary.json', 'claude-launch',
  'received', 'outgoing', 'pictures', 'browser', 'tool-keys', 'claude-marketplace', 'extension-files', 'telegram-server',
];

export function forgetHome(dir: string): string[] {
  for (const name of readdirSync(dir)) {
    // A private write cut short leaves its copy beside the file, ending in ".next".
    if (OWN.includes(name) || OWN.some((own) => name.startsWith(`${own}.`) && name.endsWith('.next'))) rmSync(join(dir, name), { recursive: true, force: true });
  }
  const left = readdirSync(dir);
  if (!left.length) rmdirSync(dir);
  return left;
}

/** The lock, once whatever was stopping has let it go. */
async function lockWhenFree(home: Home): Promise<() => void> {
  for (const end = Date.now() + 10_000; ; await sleep(250)) {
    try {
      return home.lock();
    } catch (error) {
      if (!(error instanceof AlreadyRunning)) throw error;
      if (Date.now() > end) throw new Error('NudgeDeck is still running. Stop it (Ctrl+C where "nudgedeck start" runs), then run "nudgedeck uninstall" again.');
    }
  }
}

export async function uninstall(prompt: Prompt, home: Home): Promise<void> {
  if (home.usesLocalApi()) throw new Error('Move the bot back to Telegram’s cloud before uninstalling: run "nudgedeck local-api", say no, and start NudgeDeck once.');
  const prefix = installedPrefix();
  prompt.say(`This removes NudgeDeck from this computer:
  - its start-at-login entry and its Claude Code and Codex connections
  - the bot token, settings and saved state in ${home.dir}
  - every file you sent from your phone, which is kept in ${join(home.dir, 'received')}${prefix ? '\n  - the nudgedeck command' : ''}
Open questions can no longer be answered.`);
  if (!(await prompt.yes('Remove it all?', false))) return prompt.say('Nothing was removed.');
  if (autostarts(home.dir)) removeAutostart();
  const unlock = await lockWhenFree(home);
  const left: string[] = [];
  try {
    const store = new Store(home.database);
    try { await disconnect(home, store); } finally { store.close(); }
    left.push(...removeClaude(home, findTool('claude-code')), ...removeCodex(home, findTool('codex')));
  } finally {
    unlock();
  }
  const dir = home.dir;
  const others = forgetHome(dir);
  if (others.length) left.push(`files NudgeDeck did not make, in ${dir}: ${others.join(', ')}`);
  if (prefix) {
    try {
      execFileSync(npm(), ['uninstall', '--global', '--prefix', prefix, 'nudgedeck'], { stdio: 'ignore' });
    } catch {
      left.push('the nudgedeck command: run "npm uninstall -g nudgedeck"');
    }
  } else {
    left.push(`the program itself, which runs from ${ROOT}: run "npm uninstall -g nudgedeck" and delete that folder`);
  }
  prompt.say(left.length ? `\nRemoved, except:\n${left.map((item) => `  - ${item}`).join('\n')}` : '\nNudgeDeck is removed.');
  prompt.say('Your bot still exists in Telegram; delete it in @BotFather if you no longer want it. Remove any "nudgedeck" entry you added to Cursor or another tool.');
}

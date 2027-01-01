/* What the installed package does to itself: update, and remove everything it made. */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { disconnect } from '../core/account.ts';
import { AlreadyRunning, type Home } from '../core/config.ts';
import { Store } from '../core/store.ts';
import { findTool, installClaude, removeClaude, removeCodex } from '../hooks/setup.ts';
import { autostarts, installAutostart, removeAutostart } from './autostart.ts';
import type { Prompt } from './prompt.ts';
import { serviceStatus } from './service.ts';

const PROJECT = 'github.com/farazyb/nudgedeck';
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

/** Whether the service answers within a few seconds of being started. */
export async function comesUp(home: Home, milliseconds = 15_000): Promise<boolean> {
  for (const end = Date.now() + milliseconds; Date.now() < end; await sleep(250)) {
    if (await serviceStatus(home)) return true;
  }
  return false;
}

export const WHY_NOT_STARTED = process.platform === 'darwin'
  ? 'Look at service.log in NudgeDeck’s folder, or run "nudgedeck start" to see why.'
  : 'Run "journalctl --user -u nudgedeck" to see why.';

type Run = (file: string, args: string[], options: { encoding?: 'utf8'; stdio: 'inherit' | ['ignore', 'pipe', 'pipe'] }) => unknown;

export function update(version: string, say: (text: string) => void, prefix = installedPrefix(), run: Run = execFileSync): void {
  if (!prefix) return say(`This copy runs from ${ROOT}, not from an npm install. Update that folder instead.`);
  let published: { version?: string; 'repository.url'?: string };
  try {
    published = JSON.parse(run(npm(), ['view', 'nudgedeck', 'version', 'repository.url', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) as string) as typeof published;
  } catch {
    throw new Error('npm could not look up NudgeDeck. Check your connection and try again.');
  }
  // A package of the same name that is not this project is never installed over it.
  if (!published.version || !published['repository.url']?.includes(PROJECT)) throw new Error('npm’s "nudgedeck" package is not from this project. Nothing was changed.');
  if (!newer(published.version, version)) return say(`NudgeDeck ${version} is the newest version.`);
  run(npm(), ['install', '--global', '--prefix', prefix, `nudgedeck@${published.version}`], { stdio: 'inherit' });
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
    launchAtLogin(home);
    say((await comesUp(home)) ? `NudgeDeck ${version} is running.` : `NudgeDeck ${version} did not start. ${WHY_NOT_STARTED}`);
  } else if (await serviceStatus(home)) {
    say(`NudgeDeck ${version} is installed. Stop the running one and run "nudgedeck start" again.`);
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

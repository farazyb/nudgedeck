import { execFileSync } from 'node:child_process';
import { accessSync, constants, cpSync, existsSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Home } from '../core/config.ts';
import { privateDir, readIfPresent, writePrivate } from '../core/paths.ts';
import { type Agent, WAIT_SECONDS, record } from './protocol.ts';

const shell = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

export function findTool(agent: Agent): string | undefined {
  const name = agent === 'claude-code' ? 'claude' : 'codex';
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const path = resolve(dir, name);
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch { /* Try the next entry in PATH. */ }
  }
}

export function installClaude(home: Home, launcher: string, claude: string): void {
  const marketplace = privateDir(join(home.dir, 'claude-marketplace'));
  const manifest = privateDir(join(marketplace, '.claude-plugin'));
  const plugin = join(marketplace, 'claude-code');
  cpSync(fileURLToPath(new URL('../../plugins/claude-code', import.meta.url)), plugin, { recursive: true });
  writePrivate(join(manifest, 'marketplace.json'), JSON.stringify({
    name: 'nudgedeck-local', owner: { name: 'NudgeDeck' },
    plugins: [{ name: 'nudgedeck', source: './claude-code', description: 'Answer Claude Code from Telegram' }],
  }));
  writePrivate(launcher, `#!/bin/sh\nexport NUDGEDECK_HOME=${shell(home.dir)}\nexec ${shell(process.execPath)} ${shell(fileURLToPath(new URL('../cli/main.js', import.meta.url)))} "$@"\n`);
  // Use sh to run the private launcher; no executable bit is needed.
  const installed = '/bin/sh ' + shell(launcher);
  const hooks = join(plugin, 'hooks', 'hooks.json');
  const template = JSON.parse(readIfPresent(hooks)!) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
  for (const groups of Object.values(template.hooks)) for (const group of groups) for (const hook of group.hooks) {
    hook.command = `${installed} hook claude-code`;
  }
  writePrivate(hooks, JSON.stringify(template));
  writePrivate(join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { nudgedeck: { type: 'stdio', command: '/bin/sh', args: [launcher, 'mcp', 'claude-code'] } } }));
  for (const args of [['plugin', 'marketplace', 'add', marketplace], ['plugin', 'install', 'nudgedeck@nudgedeck-local', '--scope', 'user']]) {
    try { execFileSync(claude, args, { stdio: 'ignore', timeout: 15_000 }); }
    catch { throw new Error('Claude Code did not install the NudgeDeck plugin. Open Claude Code to check that local plugin installation is allowed.'); }
  }
}

/** What `installClaude` added, and Claude Code's copies of it. Returns the words for anything left behind. */
export function removeClaude(home: Home, claude: string | undefined): string[] {
  const left: string[] = [];
  const installed = existsSync(join(home.dir, 'claude-marketplace'));
  const run = (args: string[]): boolean => {
    try { execFileSync(claude!, args, { stdio: 'ignore', timeout: 15_000 }); return true; }
    catch { return false; }
  };
  if (installed) {
    const removed = claude && run(['plugin', 'uninstall', 'nudgedeck@nudgedeck-local', '--scope', 'user']) && run(['plugin', 'marketplace', 'remove', 'nudgedeck-local']);
    if (removed) rmSync(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'plugins', 'cache', 'nudgedeck-local'), { recursive: true, force: true });
    else left.push('the Claude Code plugin: run "claude plugin uninstall nudgedeck@nudgedeck-local" and "claude plugin marketplace remove nudgedeck-local"');
  }
  // The server the README has people add by hand.
  if (claude && run(['mcp', 'get', 'nudgedeck']) && !run(['mcp', 'remove', '--scope', 'user', 'nudgedeck'])) {
    left.push('the Claude Code server: run "claude mcp remove nudgedeck"');
  }
  return left;
}

const HOOK_STATUS = 'Waiting for NudgeDeck approval';

/** Whether a hook entry is one this copy or an earlier install of it wrote. */
const ours = (entry: unknown): boolean =>
  record(entry)?.statusMessage === HOOK_STATUS && typeof record(entry)?.command === 'string' && (record(entry)!.command as string).endsWith(' hook codex');

const without = (groups: unknown[], drop: (entry: unknown) => boolean): unknown[] => groups.flatMap((group) => {
  const object = record(group);
  if (!Array.isArray(object?.hooks)) return [group];
  const entries = object.hooks.filter((entry) => !drop(entry));
  return entries.length ? [{ ...object, hooks: entries }] : [];
});

/** Takes out this copy's approval hook and the server added by hand, leaving everyone else's. */
export function removeCodex(home: Home, codex: string | undefined, folder = process.env.CODEX_HOME || join(homedir(), '.codex')): string[] {
  const left: string[] = [];
  const path = join(folder, 'hooks.json');
  try {
    const text = readIfPresent(path);
    const config = text === undefined ? undefined : record(JSON.parse(text));
    const hooks = config && record(config.hooks);
    if (config && hooks && Array.isArray(hooks.PermissionRequest)) {
      const mine = (entry: unknown): boolean => ours(entry) && (record(entry)!.command as string).startsWith(`NUDGEDECK_HOME=${shell(home.dir)} `);
      const kept = without(hooks.PermissionRequest, mine);
      if (JSON.stringify(kept) !== JSON.stringify(hooks.PermissionRequest)) {
        writePrivate(path, `${JSON.stringify({ ...config, hooks: { ...hooks, PermissionRequest: kept.length ? kept : undefined } }, null, 2)}\n`);
      }
    }
  } catch {
    left.push(`the Codex hook: remove the NudgeDeck entry from ${path}`);
  }
  if (codex) {
    const run = (args: string[]): boolean => {
      try { execFileSync(codex, args, { stdio: 'ignore', timeout: 15_000 }); return true; }
      catch { return false; }
    };
    if (run(['mcp', 'get', 'nudgedeck']) && !run(['mcp', 'remove', 'nudgedeck'])) left.push('the Codex server: run "codex mcp remove nudgedeck"');
  }
  return left;
}

export function installCodex(home: Home, folder = process.env.CODEX_HOME || join(homedir(), '.codex')): void {
  // Don't change permissions on an existing tool directory.
  if (!existsSync(folder)) privateDir(folder);
  const path = join(folder, 'hooks.json');
  const text = readIfPresent(path);
  const config = text === undefined ? {} : record(JSON.parse(text));
  const hooks = config && (config.hooks === undefined ? {} : record(config.hooks));
  const groups = hooks?.PermissionRequest ?? [];
  if (!config || !hooks || !Array.isArray(groups)) throw new Error('Codex hooks.json has an unsupported shape. I did not change it.');
  const command = `NUDGEDECK_HOME=${shell(home.dir)} ${shell(process.execPath)} ${shell(fileURLToPath(new URL('../cli/main.js', import.meta.url)))} hook codex`;
  const statusMessage = HOOK_STATUS;
  // Keep the command stable across repeated setup so the user's trust stays valid.
  if (groups.some((group) => Array.isArray(record(group)?.hooks) && (group.hooks as unknown[]).some((entry) => record(entry)?.command === command))) return;
  const retained = without(groups, ours);
  const handler = { type: 'command', command, timeout: WAIT_SECONDS + 5, statusMessage };
  writePrivate(path, `${JSON.stringify({ ...config, hooks: { ...hooks, PermissionRequest: [...retained, { hooks: [handler] }] } }, null, 2)}\n`);
}

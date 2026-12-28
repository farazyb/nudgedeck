import { randomUUID } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Everything a person's copy owns lives under one private folder. */
export function defaultHome(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (env.NUDGEDECK_HOME) return env.NUDGEDECK_HOME;
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'nudgedeck');
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'nudgedeck');
}

export function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

/** A copy beside `path`, under a name no other writer uses, so two at once cannot mix their bytes. */
function beside(path: string, content: string | Uint8Array): string {
  const next = `${path}.${randomUUID()}.next`;
  writeFileSync(next, content, { mode: 0o600, flag: 'wx' });
  chmodSync(next, 0o600);
  return next;
}

export function writePrivate(path: string, content: string | Uint8Array): void {
  renameSync(beside(path, content), path);
}

/** Writes the file whole, or leaves the one already there: whoever was first keeps theirs. */
export function createPrivate(path: string, content: string): void {
  const next = beside(path, content);
  try {
    // Unlike a rename, a link never replaces.
    linkSync(next, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    rmSync(next, { force: true });
  }
}

export function readIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

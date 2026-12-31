import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { decode } from '@toon-format/toon';
import { delimiter, isAbsolute, join } from 'node:path';

export const COMMAND = 'infinitary-axi';
export const NOT_FOUND = 'Infinitary command was not found. Open Infinitary, install its command, then restart NudgeDeck from your own terminal.';
export const NO_RESULT = 'Infinitary did not confirm the request. Check Infinitary before trying it again.';

export function findCommand(): string | undefined {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return undefined;
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    const path = join(dir, COMMAND);
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch { /* PATH may include unavailable folders. */ }
  }
  return undefined;
}

export class Refused extends Error {}

export interface Axi {
  read<T>(channel: ReadChannel, args?: unknown[]): Promise<T>;
  send<T>(channel: WriteChannel, args: unknown[]): Promise<T>;
}

type ReadChannel = 'inf:conversation:thread' | 'inf:cards:list' | 'inf:cards:places' | 'inf:cards:past' | 'inf:cards:thread' | 'inf:cards:picture' | 'inf:cards:file' | 'inf:tasks:board';
type WriteChannel = 'inf:cards:act' | 'inf:cards:note-done' | 'inf:cards:reply' | 'inf:converse' | 'inf:task:steer' | 'inf:task:run';

export function ownerCommand(path: string | undefined, scratch: string, signal?: AbortSignal, grant?: { current(): boolean; atomic<T>(work: () => T): T }): Axi {
  async function invoke<T>(channel: ReadChannel | WriteChannel, args: unknown[]): Promise<T> {
    if (!path) throw new Refused(NOT_FOUND);
    signal?.throwIfAborted();
    const folder = args.length ? await mkdtemp(join(scratch, 'request-')) : undefined;
    try {
      const flags = ['api', channel, '--json'];
      if (folder) {
        const input = join(folder, 'args.json');
        await writeFile(input, JSON.stringify(args), { mode: 0o600 });
        flags.push('--input', input);
      }
      // Preparing the request yields; a grant checked by the caller may have expired since.
      return await new Promise<T>((resolve, reject) => {
        const start = () => {
          signal?.throwIfAborted();
          if (grant && !grant.current()) throw new Refused('The Telegram owner or bridge grant changed. Nothing was sent to Infinitary.');
          execFile(path, flags, { signal, timeout: 25_000, maxBuffer: 96 * 1024 * 1024 }, (failure, stdout, stderr) => {
            let result: { channel?: string; value?: T; error?: string; code?: string } | undefined;
            try { result = JSON.parse(stdout); } catch { /* The launcher can fail before the JSON command runs. */ }
            if (typeof result?.error === 'string') return reject(new Refused(result.error));
            const launcher = (stderr.trim() || stdout.trim());
            const said = /^error: ([^\r\n]+)\r?\ncode: (NO_CHANNEL|REFUSED)(?:\r?\n|$)/.exec(launcher);
            if (failure && said && !said[1].startsWith('"')) return reject(new Refused(said[1]));
            if (failure && launcher.startsWith('error:')) {
              try {
                const refused = decode(launcher) as { error?: unknown };
                if (typeof refused.error === 'string') return reject(new Refused(refused.error));
              } catch { /* An incomplete response does not establish that a write was refused. */ }
            }
            if (failure || result?.channel !== channel || !Object.hasOwn(result, 'value')) return reject(new Error(NO_RESULT));
            resolve(result.value as T);
          });
        };
        if (grant) grant.atomic(start);
        else start();
      });
    } finally {
      if (folder) await rm(folder, { recursive: true, force: true });
    }
  }
  return { read: (channel, args = []) => invoke(channel, args), send: invoke };
}

export function confirmed(result: { ok?: boolean; text?: string; refusal?: string }): void {
  if (result.refusal) throw new Refused(result.refusal);
  if (result.ok === false) throw new Refused(result.text || 'Infinitary refused the request.');
}

export function accepted(result: { ok?: boolean; text?: string; refusal?: string }): void {
  confirmed(result);
  if (result.ok !== true) throw new Error(NO_RESULT);
}

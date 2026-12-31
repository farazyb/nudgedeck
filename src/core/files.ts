/* Files a tool sends to the owner: checked, copied aside and queued, so a later change or restart cannot alter what goes out. */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, createReadStream, createWriteStream, fstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Home } from './config.ts';
import { label, loadCard, type Context } from './context.ts';
import type { SendFilesResult } from './extension.ts';
import { megabytes } from './incoming.ts';
import type { CardSpec, FileRef, Origin, Picture } from './model.ts';
import { disconnects, generation } from './owner.ts';
import { writePrivate } from './paths.ts';
import { enqueue } from './queue.ts';
import { say, type CardRef } from './say.ts';

const MB = 1024 * 1024;
export const PICTURE_LIMIT = 10 * MB;
const CAPTION = 1024;
const GROUP = 10;

/** The real location, refused when it is one of NudgeDeck's own private files. */
function checked(ctx: Context, path: string, extensionFiles?: string): { real: string; size: number } | string {
  if (!isAbsolute(path)) return 'the path is not absolute';
  let real: string;
  let stats;
  try {
    real = realpathSync(path);
    stats = statSync(real);
  } catch {
    return 'there is no file there that can be read';
  }
  if (!stats.isFile()) return 'it is not a file';
  if (real.startsWith(realpathSync(ctx.home.dir) + sep) && !(extensionFiles && real.startsWith(extensionFiles + sep))) return 'NudgeDeck does not send its own private files';
  return { real, size: stats.size };
}

export async function sendFiles(
  ctx: Context,
  origin: Origin,
  paths: string[],
  /** `since` counts the disconnects when the bot was found set up: copying takes a while, and one meanwhile refuses them. */
  options: { caption?: string; card?: CardRef; since: number; ownerSession?: number; ownerSource?: string; key?: string; extensionFiles?: string; admit?: () => Promise<boolean> },
): Promise<SendFilesResult> {
  const limit = ctx.connect().sendLimit;
  const prior = options.key ? ctx.store.meta(options.key) : undefined;
  if (prior) return { sent: [], refused: JSON.parse(prior) as SendFilesResult['refused'], queued: [] };
  const sent: FileRef[] = [];
  const from: string[] = [];
  const refused: SendFilesResult['refused'] = [];
  const notices: string[] = [];
  const refuse = (path: string, reason: string, note = ''): void => {
    refused.push({ path, reason });
    notices.push(`${basename(path)} was not sent: ${reason}.${note}`);
  };
  const tooLarge = (path: string, size: string): void =>
    refuse(path, `it is ${size} and a Telegram bot can send up to ${limit / MB} MB`, ` It is on the computer running NudgeDeck, at ${path}`);
  for (const path of paths) {
    const found = checked(ctx, path, options.extensionFiles);
    if (typeof found === 'string') {
      refuse(path, found);
      continue;
    }
    if (found.size > limit) {
      tooLarge(path, megabytes(found.size));
      continue;
    }
    const folder = join(ctx.home.outgoing, `send-${randomUUID()}`);
    mkdirSync(folder, { mode: 0o700 });
    // The name the tool gave, so a link does not rename the file.
    const name = basename(path);
    const copy = join(folder, name);
    const hash = createHash('sha256');
    let size = 0;
    try {
      await pipeline(
        createReadStream(found.real),
        new Transform({
          transform(chunk: Buffer, _encoding, done) {
            hash.update(chunk);
            size += chunk.length;
            // The file may grow while it is read.
            done(size > limit ? new Error('over the limit') : null, chunk);
          },
        }),
        createWriteStream(copy, { mode: 0o600 }),
      );
    } catch {
      rmSync(folder, { recursive: true, force: true });
      if (size > limit) tooLarge(path, `over ${limit / MB} MB`);
      else refuse(path, 'it could not be read');
      continue;
    }
    sent.push({ name, path: copy, size, sha256: hash.digest('hex') });
    from.push(path);
  }

  if (options.admit) {
    try {
      if (!(await options.admit())) {
        dropStaged(sent);
        return { sent: [], refused: [], queued: [] };
      }
    } catch (error) {
      dropStaged(sent);
      throw error;
    }
  }
  const head = label({ origin });
  const card = options.card;
  const queued: number[] = [];
  ctx.store.tx(() => {
    if (disconnects(ctx.store) !== options.since || (options.ownerSession !== undefined && generation(ctx.store) !== options.ownerSession)) {
      dropStaged(sent.splice(0));
      refused.push(...from.map((path) => ({ path, reason: 'NudgeDeck was disconnected' })));
      return;
    }
    if (options.admit && card) {
      const current = loadCard(ctx, card.id);
      if (current?.status !== 'open' || current.version !== card.version) {
        dropStaged(sent.splice(0));
        return;
      }
    }
    if (options.key) ctx.store.setMeta(options.key, JSON.stringify(refused));
    const pin = options.admit ? { key: options.key } : undefined;
    const { ownerSession, ownerSource } = options;
    const full = options.caption ? `${head}\n${options.caption}` : head;
    // A longer note than a caption holds goes first as its own message.
    const fits = full.length <= CAPTION;
    if (!fits && sent.length) queued.push(...say(ctx, options.caption!, { head, origin, card, ownerSession, ownerSource }));
    for (let i = 0; i < sent.length; i += GROUP) {
      const last = i + GROUP >= sent.length;
      queued.push(enqueue(ctx, 'files', { files: sent.slice(i, i + GROUP), originals: from.slice(i, i + GROUP), caption: last && fits ? full : head, origin, card, ownerSession, ownerSource, pin }));
    }
    for (const notice of notices) say(ctx, notice, { head, origin, card, ownerSession, ownerSource });
  });
  return { sent, refused, queued };
}

/** Removes the copies made for files that are sent, or never will be. The originals are not touched. */
export function dropStaged(files: FileRef[]): void {
  for (const file of files) rmSync(dirname(file.path), { recursive: true, force: true });
}

/** Where a card's pictures are drawn until they are sent. */
export const drawingFolder = (home: Home, id: number, version: number): string => join(home.outgoing, `card-${id}-${version}`);

/** At start, removes each copy and drawing that no waiting job will use: a stopped process can leave them. */
export function dropUnheld(ctx: Context): void {
  const held = new Set<string>();
  const waiting = "SELECT kind, payload FROM jobs WHERE status NOT IN ('failed','cancelled') AND kind IN ('files','card')";
  for (const job of ctx.store.all<{ kind: string; payload: string }>(waiting)) {
    const payload = JSON.parse(job.payload) as { files: FileRef[]; id: number; version: number };
    if (job.kind === 'card') held.add(basename(drawingFolder(ctx.home, payload.id, payload.version)));
    else for (const file of payload.files) held.add(basename(dirname(file.path)));
  }
  for (const name of readdirSync(ctx.home.outgoing)) {
    if (!held.has(name)) rmSync(join(ctx.home.outgoing, name), { recursive: true, force: true });
  }
}

/** Removes only unfinished writes, never files already handed to a tool. */
export function dropPartialDownloads(home: Home): void {
  const received = home.received;
  for (const folder of readdirSync(received, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    const path = join(received, folder.name);
    for (const name of readdirSync(path)) {
      if (/^\.nudgedeck-[0-9a-f-]{36}\.part$/.test(name)) rmSync(join(path, name), { force: true });
    }
  }
}

/**
 * A picture's bytes, read once. It is opened without waiting and checked again once open, so a path
 * swapped for a pipe or device in between cannot hang the service or fill its memory.
 */
function readPicture(path: string): Buffer {
  const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(file).isFile()) throw new Error('it is not a file');
    const buffer = Buffer.alloc(PICTURE_LIMIT + 1);
    let size = 0;
    for (let read = 1; read > 0 && size < buffer.length; size += read) read = readSync(file, buffer, size, buffer.length - size, null);
    if (size > PICTURE_LIMIT) throw new Error(`it is over the limit of ${PICTURE_LIMIT / MB} MB`);
    return buffer.subarray(0, size);
  } finally {
    closeSync(file);
  }
}

/**
 * Keeps a card's pictures as they were when it was asked. Each copy is named by its content, so the
 * same question with the same pictures reads the same.
 */
export function keepPictures(ctx: Context, spec: CardSpec, extensionFiles?: string): CardSpec {
  if (!spec.pictures?.length) return spec;
  if (new Set(spec.pictures.map((p) => p.name)).size !== spec.pictures.length) throw new Error('Two pictures have the same name.');
  const pictures = spec.pictures.map((picture): Picture => {
    const found = checked(ctx, picture.path, extensionFiles);
    if (typeof found === 'string') throw new Error(`Picture ${picture.name}: ${found}.`);
    if (found.size > PICTURE_LIMIT) throw new Error(`Picture ${picture.name} is ${megabytes(found.size)}; the limit is 10 MB.`);
    const bytes = readPicture(found.real);
    const copy = join(ctx.home.pictures, `${createHash('sha256').update(bytes).digest('hex')}${extname(found.real)}`);
    writePrivate(copy, bytes);
    return { ...picture, path: copy };
  });
  return { ...spec, pictures };
}

/** Removes the pictures no open card holds; a card that takes no more answers is never drawn again. */
export function dropPictures(ctx: Context): void {
  const open = ctx.store.all<{ id: number }>("SELECT id FROM cards WHERE status='open'");
  const held = new Set(open.flatMap(({ id }) => (loadCard(ctx, id)!.data.pictures ?? []).map((p) => p.path)));
  for (const name of readdirSync(ctx.home.pictures)) {
    const path = join(ctx.home.pictures, name);
    if (!held.has(path)) rmSync(path, { force: true });
  }
}

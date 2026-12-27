/* Files a tool sends to the owner: checked, copied aside and queued, so a later change or restart cannot alter what goes out. */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, createReadStream, createWriteStream, fstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { label, loadCard, type Context } from './context.ts';
import type { SendFilesResult } from './extension.ts';
import { megabytes } from './incoming.ts';
import type { CardSpec, FileRef, Origin, Picture } from './model.ts';
import { writePrivate } from './paths.ts';
import { enqueue } from './queue.ts';
import { say, type CardRef } from './say.ts';

const MB = 1024 * 1024;
/** The most Telegram's own server takes from a bot. */
export const SEND_LIMIT = 50 * MB;
export const PICTURE_LIMIT = 10 * MB;
const CAPTION = 1024;
const GROUP = 10;

/** The real location, refused when it is one of NudgeDeck's own private files. */
function checked(ctx: Context, path: string): { real: string; size: number } | string {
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
  if (real === ctx.home.dir || real.startsWith(realpathSync(ctx.home.dir) + sep)) return 'NudgeDeck does not send its own private files';
  return { real, size: stats.size };
}

export async function sendFiles(
  ctx: Context,
  origin: Origin,
  paths: string[],
  options: { caption?: string; card?: CardRef },
): Promise<SendFilesResult> {
  const sent: FileRef[] = [];
  const refused: SendFilesResult['refused'] = [];
  const notices: string[] = [];
  for (const path of paths) {
    const found = checked(ctx, path);
    if (typeof found === 'string') {
      refused.push({ path, reason: found });
      notices.push(`${basename(path)} was not sent: ${found}.`);
      continue;
    }
    if (found.size > SEND_LIMIT) {
      const reason = `it is ${megabytes(found.size)} and a Telegram bot can send up to ${SEND_LIMIT / MB} MB`;
      refused.push({ path, reason });
      notices.push(`${basename(path)} was not sent: ${reason}. It is on the computer running NudgeDeck, at ${path}`);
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
            done(null, chunk);
          },
        }),
        createWriteStream(copy, { mode: 0o600 }),
      );
    } catch {
      rmSync(folder, { recursive: true, force: true });
      refused.push({ path, reason: 'it could not be read' });
      notices.push(`${name} was not sent: it could not be read.`);
      continue;
    }
    sent.push({ name, path: copy, size, sha256: hash.digest('hex') });
  }

  const head = label({ origin });
  const card = options.card;
  const queued: number[] = [];
  ctx.store.tx(() => {
    const full = options.caption ? `${head}\n${options.caption}` : head;
    // A longer note than a caption holds goes first as its own message.
    const fits = full.length <= CAPTION;
    if (!fits && sent.length) queued.push(...say(ctx, options.caption!, { head, origin, card }));
    for (let i = 0; i < sent.length; i += GROUP) {
      const last = i + GROUP >= sent.length;
      queued.push(enqueue(ctx, 'files', { files: sent.slice(i, i + GROUP), caption: last && fits ? full : head, origin, card }));
    }
    for (const notice of notices) say(ctx, notice, { head, origin, card });
  });
  return { sent, refused, queued };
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
export function keepPictures(ctx: Context, spec: CardSpec): CardSpec {
  if (!spec.pictures?.length) return spec;
  const pictures = spec.pictures.map((picture): Picture => {
    const found = checked(ctx, picture.path);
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

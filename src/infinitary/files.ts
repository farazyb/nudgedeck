import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { FileRef } from '../core/model.ts';
import { Refused, type Axi } from './axi.ts';
import { sha, type CardFile } from './cards.ts';

const MIB = 1024 * 1024;
const PICTURE = 5 * MIB;
const INLINE = 25 * MIB;
const REFERENCE = 1024 * MIB;
const PIECE = MIB;

function nameOf(name: string, limit: number): string {
  const leaf = basename(name.replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f]/g, '_');
  // Truncate without splitting a UTF-8 character or dropping the extension on an ordinary name.
  const suffix = /\.[^.]{1,14}$/.exec(leaf)?.[0] ?? '';
  if (!leaf || leaf === '..' || leaf === '.') return 'document';
  if (Buffer.byteLength(leaf) <= limit) return leaf;
  let out = '';
  for (const point of leaf.slice(0, leaf.length - suffix.length)) {
    if (Buffer.byteLength(out + point + suffix) > limit) break;
    out += point;
  }
  return out + suffix;
}

function mime(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return undefined;
}

interface Attachments {
  images?: { name: string; mimeType: string; data: string }[];
  attachedFiles?: ({ name: string; data: string } | { kind: 'reference'; name: string; path: string; bytes: number; sha256: string })[];
}

export async function attachments(files: FileRef[]): Promise<Attachments> {
  const images: NonNullable<Attachments['images']> = [];
  const attachedFiles: NonNullable<Attachments['attachedFiles']> = [];
  let pictures = 0;
  let documents = 0;
  for (const file of files) {
    const name = nameOf(file.name, 120);
    if (!isAbsolute(file.path) || !file.size || file.size > REFERENCE || Buffer.byteLength(file.path) > 4096) {
      throw new Refused(`${name} is ${file.size} bytes. Infinitary accepts non-empty files up to 1 GB by local reference. It is still on the computer at ${file.path}.`);
    }
    let stream;
    try {
      stream = await open(file.path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      const st = await stream.stat();
      if (!st.isFile() || st.size !== file.size) throw new Error('size');
      const header = Buffer.alloc(12);
      await stream.read(header, 0, header.length, 0);
      const type = mime(header);
      const inPicture = Boolean(type && file.size <= PICTURE && pictures + file.size <= INLINE);
      const inDocument = !type && documents + file.size <= INLINE;
      if (inPicture || inDocument) {
        const bytes = Buffer.alloc(file.size);
        let at = 0;
        while (at < bytes.length) {
          const { bytesRead } = await stream.read(bytes, at, bytes.length - at, at);
          if (!bytesRead) throw new Error('size');
          at += bytesRead;
        }
        if (sha(bytes) !== file.sha256) throw new Error('digest');
        if (inPicture) {
          pictures += bytes.length;
          images.push({ name, mimeType: type!, data: bytes.toString('base64') });
        } else {
          documents += bytes.length;
          attachedFiles.push({ name, data: bytes.toString('base64') });
        }
      } else {
        // The receiving contract verifies the digest again when opening the reference.
        const hash = createHash('sha256');
        let bytes = 0;
        for await (const chunk of stream.createReadStream({ start: 0, end: file.size, autoClose: false })) {
          bytes += chunk.length;
          hash.update(chunk);
        }
        if (bytes !== file.size || hash.digest('hex') !== file.sha256) throw new Error('digest');
        attachedFiles.push({ kind: 'reference', name, path: file.path, bytes, sha256: file.sha256 });
      }
    } catch {
      throw new Refused(`${name} could not be verified and was not sent to Infinitary.`);
    } finally {
      await stream?.close();
    }
  }
  return { ...(images.length ? { images } : {}), ...(attachedFiles.length ? { attachedFiles } : {}) };
}

const piece = z.object({ name: z.string(), bytes: z.number(), sha256: z.string(), offset: z.number(), data: z.base64() });

export async function verifiedFile(axi: Pick<Axi, 'read'>, card: string, file: CardFile, root: string): Promise<string> {
  if (file.bytes > REFERENCE) throw new Refused('The card file exceeds the 1 GB limit. Open it in Infinitary.');
  const folder = join(root, sha(`${card}\n${file.id}\n${file.sha256}`));
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const temporary = join(folder, `.part-${randomUUID()}`);
  const result = join(folder, nameOf(file.name, 255));
  const output = await open(temporary, 'wx', 0o600);
  try {
    const hash = createHash('sha256');
    for (let offset = 0; offset < file.bytes;) {
      const got = piece.parse(await axi.read('inf:cards:file', [card, file.id, offset]));
      const bytes = Buffer.from(got.data, 'base64');
      if (got.offset !== offset || got.bytes !== file.bytes || got.sha256 !== file.sha256 || got.name !== file.name || bytes.length !== Math.min(PIECE, file.bytes - offset)) {
        throw new Refused('The file returned by Infinitary did not match the card’s file description. It was not sent.');
      }
      hash.update(bytes);
      for (let start = 0; start < bytes.length;) {
        const { bytesWritten } = await output.write(bytes, start, bytes.length - start, offset);
        if (!bytesWritten) throw new Error('Could not write the card file.');
        offset += bytesWritten;
        start += bytesWritten;
      }
    }
    if (hash.digest('hex') !== file.sha256) throw new Refused('The file returned by Infinitary did not match its SHA-256. It was not sent.');
    await output.close();
    await rename(temporary, result);
    return result;
  } finally {
    await output.close();
    await rm(temporary, { force: true });
  }
}

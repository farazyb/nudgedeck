import { mkdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { Message, TgFile } from './telegram.ts';

/** The largest file Telegram's own server lets a bot download. */
export const RECEIVE_LIMIT = 20 * 1024 * 1024;

export interface Attachment {
  fileId: string;
  message: number;
  name: string;
  size?: number;
  /** The words of the message that carried it. */
  words: string;
}

const EXTENSION: Record<string, string> = {
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'video/mp4': '.mp4',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'application/x-tgsticker': '.tgs',
  'video/webm': '.webm',
};

export function attachment(message: Message): Attachment | undefined {
  const named = (file: TgFile, kind: string, fallback: string): Attachment => ({
    fileId: file.file_id,
    message: message.message_id,
    name: file.file_name ?? `${kind}-${message.message_id}${EXTENSION[file.mime_type ?? ''] ?? fallback}`,
    size: file.file_size,
    words: words(message),
  });
  // An animation also arrives as a document; it is one file.
  if (message.animation) return named(message.animation, 'animation', '.mp4');
  if (message.document) return named(message.document, 'file', '');
  // Telegram lists a photo's sizes in no promised order.
  const photo = message.photo?.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
  if (photo) return named(photo, 'photo', '.jpg');
  if (message.video) return named(message.video, 'video', '.mp4');
  if (message.audio) return named(message.audio, 'audio', '.mp3');
  if (message.voice) return named(message.voice, 'voice', '.ogg');
  if (message.video_note) return named(message.video_note, 'video-note', '.mp4');
  if (message.sticker) return named(message.sticker, 'sticker', '.webp');
  return undefined;
}

/** The message's words, with things that are not files written out. Empty when there is nothing to pass on. */
export function words(message: Message): string {
  const lines: string[] = [];
  const origin = message.forward_origin;
  if (origin) {
    const from =
      origin.sender_user?.first_name ?? origin.sender_user_name ?? origin.sender_chat?.title ?? origin.chat?.title ?? 'someone';
    lines.push(`Forwarded from ${from}:`);
  }
  if (message.venue) {
    const { title, address, location } = message.venue;
    lines.push(`Place: ${title}, ${address} (${location.latitude}, ${location.longitude})`);
  } else if (message.location) {
    const { latitude, longitude } = message.location;
    lines.push(`Location: ${latitude}, ${longitude} (https://maps.google.com/?q=${latitude},${longitude})`);
  }
  if (message.contact) {
    const c = message.contact;
    lines.push(`Contact: ${[c.first_name, c.last_name].filter(Boolean).join(' ')}, ${c.phone_number}`);
  }
  if (message.poll) lines.push(`Poll: ${message.poll.question}`, ...message.poll.options.map((o) => `- ${o.text}`));
  if (message.dice) lines.push(`Dice ${message.dice.emoji}: ${message.dice.value}`);
  if (message.sticker?.emoji) lines.push(`Sticker ${message.sticker.emoji}`);
  if (message.text) lines.push(message.text);
  if (message.caption) lines.push(message.caption);
  // A forward with nothing under it carries no words of its own.
  return origin && lines.length === 1 ? '' : lines.join('\n');
}

export function megabytes(size: number): string {
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/** The name a sender gave, without any folder or control characters. A dot file keeps its dot. */
export function fileName(name: string): string {
  const out = name
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .split(/[/\\]/)
    .pop()!
    .trim();
  return out && out !== '.' && out !== '..' ? out : 'file';
}

/** That name, short enough for any disk. */
export function safeName(name: string): string {
  let out = fileName(name);
  const ext = extname(out).slice(0, 20);
  while (Buffer.byteLength(out) > 180) out = out.slice(0, out.length - ext.length - 1) + ext;
  return out;
}

/** A folder per message, so two files of one name stay apart and keep their names. */
export function targetPath(received: string, group: string, name: string): string {
  const folder = join(received, group);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  return join(folder, safeName(name));
}

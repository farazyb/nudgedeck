/*
 * The one interface for tools' hooks and bridges. Everything outside the core reaches Telegram
 * through it, and the core never imports any of them.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CardSpec, CardView, FileRef, Origin, Reply } from './model.ts';

export interface Extension {
  /** Names the cards this extension owns; it sees no others. */
  readonly name: string;
  start(host: Host): Promise<Running | void>;
}

export interface Running {
  stop(): Promise<void>;
}

export type OwnerEvent =
  | { kind: 'answer'; card: CardView }
  | { kind: 'reply'; card: CardView; reply: Reply }
  /** A message that replies to nothing, offered only to an extension that takes messages. */
  | { kind: 'message'; text: string; files: FileRef[] };

export interface SendFilesResult {
  sent: FileRef[];
  /** Files too large or unreadable, each with the words the owner was told. */
  refused: { path: string; reason: string }[];
}

export type Route = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;

export interface Host {
  /** A new card. `key` lets the same question be found again instead of asked twice. */
  ask(spec: CardSpec, options?: { key?: string }): CardView;
  /** Replaces a card with a new version; the old one stops taking answers. */
  revise(id: number, spec: CardSpec): CardView;
  /** Takes the card's buttons away, saying why. For answers given elsewhere. */
  close(id: number, note: string): void;
  card(id: number): CardView | undefined;
  /** The card asked with this key whose answer has not reached its asker yet. */
  pending(key: string): CardView | undefined;
  /** Resolves when the card changes, the time runs out or the signal aborts. */
  changed(id: number, milliseconds: number, signal?: AbortSignal): Promise<void>;
  /** The answer reached the asker; the card says so. */
  received(id: number): void;
  /** A message that asks nothing. `card` puts it under that card. */
  tell(origin: Origin, text: string, options?: { title?: string; card?: number }): void;
  sendFiles(origin: Origin, paths: string[], options?: { caption?: string; card?: number }): Promise<SendFilesResult>;
  /** Events arrive at least once, in order, and survive a restart. */
  listen(handler: (event: OwnerEvent) => Promise<void>, options?: { messages?: boolean }): void;
  command(name: string, description: string, handler: (argument: string) => Promise<string | void>): void;
  /** An HTTP endpoint on this computer, behind the same Host, Origin and key checks as MCP. */
  route(path: string, handler: Route): void;
}

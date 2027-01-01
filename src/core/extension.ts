/*
 * The one interface for tools' hooks and bridges. Everything outside the core reaches Telegram
 * through it, and the core never imports any of them.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CardSpec, CardView, FileRef, Origin, Reply } from './model.ts';

export interface Extension {
  /** Names the cards this extension owns; it sees no others. */
  readonly name: string;
  /** Owner authority granted at setup; it must not follow the bot to a different owner. */
  readonly ownerSession?: number;
  start(host: Host): Promise<Running | void>;
}

export interface Running {
  stop(): Promise<void>;
}

export type OwnerEvent =
  | { kind: 'answer'; card: CardView }
  | { kind: 'reply'; card: CardView; reply: Reply; shownVersion?: number }
  /** A message that replies to nothing, offered only to an extension that takes messages. */
  | { kind: 'message'; text: string; files: FileRef[]; messageId?: number };

export interface SendFilesResult {
  /** Copied aside and queued; `delivery` of `queued` says whether they arrived. */
  sent: FileRef[];
  /** Files too large or unreadable, each with the words the owner was told. */
  refused: { path: string; reason: string }[];
  queued: number[];
}

export type Delivery = { state: 'delivered' } | { state: 'queued' } | { state: 'failed'; reason: string };

/** `tool` is the name the request's key was made for. */
export type Route = (request: IncomingMessage, response: ServerResponse, tool: string) => void | Promise<void>;

export interface Host {
  /** Aborts when the service is stopping, so nothing keeps waiting on it. */
  readonly stopping: AbortSignal;
  /** Whether the service can currently show cards for this extension. */
  available(): boolean;
  /** Private staging for files received by this owner-bound extension. */
  filesDirectory(): string;
  /** The active Bot API transport sets the size a document may be. */
  fileSendLimit(): number;
  /** Private, source-scoped state, committed together with synchronous card and queue changes. */
  state(key: string): string | undefined;
  save(key: string, value: string | undefined): void;
  atomic<T>(work: () => T): T;
  /**
   * A new card. With `key`, or `once` to use the content as the key, an open or answered card asked
   * that way before is returned instead, and nothing is sent.
   */
  ask(spec: CardSpec, options?: { key?: string; once?: boolean }): CardView;
  /** Replaces a card with a new version; the old one stops taking answers. */
  revise(id: number, spec: CardSpec): CardView;
  /** Takes the card's buttons away, saying why. For answers given elsewhere. Closing it again replaces the reason. */
  close(id: number, note: string): void;
  /** IDs of open cards owned by this extension, for recovery after a restart. */
  openCards(): number[];
  card(id: number): CardView | undefined;
  /** Resolves when the card changes, the time runs out or the signal aborts. */
  changed(id: number, milliseconds: number, signal?: AbortSignal): Promise<void>;
  /** The answer was handed back to its asker, though nothing says it arrived; the card says when. */
  returned(id: number): void;
  /** A message that asks nothing. `requireAnchor` suppresses delivery if no message from that card reached Telegram. */
  tell(origin: Origin, text: string, options?: { title?: string; card?: number; replyTo?: number; requireAnchor?: boolean }): number[];
  sendFiles(origin: Origin, paths: string[], options?: { caption?: string; card?: number; key?: string; admit?: () => Promise<boolean> }): Promise<SendFilesResult>;
  /** Waits for queued messages to reach Telegram, up to the time given. */
  delivery(queued: number[], milliseconds: number, signal?: AbortSignal): Promise<Delivery>;
  /** Events arrive at least once, in order, and survive a restart. */
  listen(handler: (event: OwnerEvent, eventId: number) => Promise<void>, options?: { messages?: boolean }): void;
  command(name: string, description: string, handler: (argument: string) => Promise<string | void>): void;
  /** An HTTP endpoint on this computer for tools holding a key, behind the same checks as MCP. */
  route(path: string, handler: Route): void;
}

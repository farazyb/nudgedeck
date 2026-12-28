import { EventEmitter } from 'node:events';
import type { Config, Home } from './config.ts';
import type { Draft } from './draft.ts';
import { emptyDraft } from './draft.ts';
import type { Layout } from './layout.ts';
import type { Answer, CardSpec, CardStatus, CardView, FileRef, Reply } from './model.ts';
import type { Log } from './redact.ts';
import type { Store } from './store.ts';
import type { Telegram } from './telegram.ts';

export interface Renderer {
  /** Draws a card into pictures saved under `folder`. */
  draw(spec: CardSpec, folder: string, theme: Config['theme']): Promise<Layout['blocks']>;
  close(): Promise<void>;
}

/** What the parts of the core share. */
export interface Context {
  home: Home;
  store: Store;
  /** A client for one bot: the token given, or the one saved now. */
  connect: (token?: string) => Telegram;
  renderer: Renderer;
  log: Log;
  now: () => number;
  /** 'job' when work was queued; 'settled' when a run of a job ended; 'card:<id>' when a card changed. */
  signal: EventEmitter;
}

export interface CardRow {
  id: number;
  source: string;
  tool: string;
  key: string | null;
  version: number;
  spec: string;
  status: CardStatus;
  draft: string;
  answer: string | null;
  delivered_at: number | null;
  closed_note: string | null;
  layout: string | null;
  created_at: number;
}

export interface LoadedCard extends CardRow {
  data: CardSpec;
  picks: Draft;
}

export function loadCard(ctx: Context, id: number): LoadedCard | undefined {
  const row = ctx.store.get<CardRow>('SELECT * FROM cards WHERE id=?', id);
  if (!row) return undefined;
  return { ...row, data: JSON.parse(row.spec) as CardSpec, picks: row.draft ? (JSON.parse(row.draft) as Draft) : emptyDraft() };
}

export function view(ctx: Context, card: LoadedCard): CardView {
  const replies = ctx.store
    .all<{ id: number; text: string; files: string; at: number }>('SELECT * FROM replies WHERE card_id=? AND pending=0 ORDER BY id', card.id)
    .map((r): Reply => ({ id: r.id, text: r.text, files: JSON.parse(r.files) as FileRef[], at: r.at }));
  return {
    id: card.id,
    version: card.version,
    status: card.status,
    spec: card.data,
    replies,
    ...(card.answer ? { answer: JSON.parse(card.answer) as Answer } : {}),
    ...(card.closed_note ? { closedNote: card.closed_note } : {}),
  };
}

export function saveDraft(ctx: Context, id: number, draft: Draft): void {
  ctx.store.run('UPDATE cards SET draft=? WHERE id=?', JSON.stringify(draft), id);
}

export function changed(ctx: Context, id: number): void {
  // After the surrounding transaction, so a waiter reads what was committed.
  queueMicrotask(() => ctx.signal.emit(`card:${id}`));
}

export function newSignal(): EventEmitter {
  const signal = new EventEmitter();
  signal.setMaxListeners(0);
  return signal;
}

export function clock(at: number): string {
  return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' }).format(at);
}

export function label(spec: { origin: { tool: string; project?: string } }): string {
  const { project, tool } = spec.origin;
  return project ? `${project} · ${tool}` : tool;
}

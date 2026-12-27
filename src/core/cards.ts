/* What happens to a card: asked, revised, picked, sent, closed. All state changes are in one transaction with the jobs that show them. */
import { changed, loadCard, saveDraft, view, type Context, type LoadedCard } from './context.ts';
import { emptyDraft, pick, resolve, write, type Draft } from './draft.ts';
import { actionsOf, type Answer, type CardSpec, type CardView, type FileRef } from './model.ts';
import { enqueue } from './queue.ts';

export function insertCard(ctx: Context, source: string, spec: CardSpec, key?: string): CardView {
  return ctx.store.tx(() => {
    const { id } = ctx.store.run(
      "INSERT INTO cards(source,tool,key,version,spec,status,draft,created_at) VALUES(?,?,?,1,?,'open',?,?)",
      source,
      spec.origin.tool,
      key ?? null,
      JSON.stringify(spec),
      JSON.stringify(emptyDraft()),
      ctx.now(),
    );
    enqueue(ctx, 'card', { id, version: 1 });
    return view(ctx, loadCard(ctx, id)!);
  });
}

export function reviseCard(ctx: Context, id: number, spec: CardSpec): CardView {
  return ctx.store.tx(() => {
    const card = loadCard(ctx, id)!;
    const version = card.version + 1;
    ctx.store.run(
      "UPDATE cards SET version=?, spec=?, status='open', draft=?, answer=NULL, delivered_at=NULL, closed_note=NULL, layout=NULL WHERE id=?",
      version,
      JSON.stringify(spec),
      JSON.stringify(emptyDraft()),
      id,
    );
    dropReview(ctx, card);
    enqueue(ctx, 'retire', { id, version: card.version });
    enqueue(ctx, 'card', { id, version });
    changed(ctx, id);
    return view(ctx, loadCard(ctx, id)!);
  });
}

export function closeCard(ctx: Context, id: number, note: string): void {
  ctx.store.tx(() => {
    const card = loadCard(ctx, id);
    if (!card || card.status !== 'open') return;
    ctx.store.run("UPDATE cards SET status='closed', closed_note=? WHERE id=?", note, id);
    dropReview(ctx, card);
    enqueue(ctx, 'refresh', { id }, { once: true });
    enqueue(ctx, 'note', { id, text: note });
    changed(ctx, id);
  });
}

function dropReview(ctx: Context, card: LoadedCard): void {
  const messageId = card.picks.review?.messageId;
  if (messageId) enqueue(ctx, 'delete', { messageId });
}

function store(ctx: Context, card: LoadedCard, draft: Draft): void {
  saveDraft(ctx, card.id, draft);
  enqueue(ctx, 'refresh', { id: card.id }, { once: true });
  if (draft.review) enqueue(ctx, 'review', { id: card.id }, { once: true });
}

export function pickOption(ctx: Context, card: LoadedCard, question: number, option: number): void {
  const q = card.data.questions?.[question];
  if (!q) return;
  // Picks change what a confirmation would send, so it starts over from the review.
  const draft = pick(q, card.picks, option);
  if (draft.review) draft.review = { ...draft.review, step: draft.review.step === 'danger' && !card.data.questions?.length ? 'danger' : 'check' };
  store(ctx, card, draft);
}

export function writeAnswer(ctx: Context, card: LoadedCard, name: string, text: string, files: FileRef[]): void {
  const q = card.data.questions?.find((item) => item.name === name);
  if (!q) return;
  const draft = write(q, card.picks, text, files);
  if (draft.review) draft.review = { ...draft.review, step: 'check' };
  store(ctx, card, draft);
}

export type Pressed = 'answered' | 'review' | 'changed' | 'missing' | 'gone';

/** A footer button. Cards with questions, and dangerous buttons, are confirmed before anything is sent. */
export function pressAction(ctx: Context, card: LoadedCard, index: number): Pressed {
  const action = actionsOf(card.data)[index];
  if (!action) return 'gone';
  const asks = Boolean(card.data.questions?.length);
  if (!asks && !action.danger) return send(ctx, card, card.picks, index);
  store(ctx, card, { ...card.picks, review: { action: index, step: asks ? 'check' : 'danger', messageId: card.picks.review?.messageId } });
  return 'review';
}

/** The Send button of a review or confirmation, carrying what it showed. */
export function confirmAction(ctx: Context, card: LoadedCard, index: number, rev: number, step: 'check' | 'danger'): Pressed {
  const action = actionsOf(card.data)[index];
  const review = card.picks.review;
  if (!action || !review || review.action !== index) return 'gone';
  if (rev !== card.picks.rev || step !== review.step) {
    enqueue(ctx, 'review', { id: card.id }, { once: true });
    return 'changed';
  }
  const resolved = resolve(card.data, card.picks, action);
  if (resolved.missing.length) return 'missing';
  if (step === 'check' && resolved.danger) {
    store(ctx, card, { ...card.picks, review: { ...review, step: 'danger' } });
    return 'review';
  }
  return send(ctx, card, card.picks, index);
}

function send(ctx: Context, card: LoadedCard, draft: Draft, index: number): Pressed {
  const action = actionsOf(card.data)[index];
  const resolved = resolve(card.data, draft, action);
  const answer: Answer = { action: action.id, fields: resolved.fields, version: card.version, at: ctx.now() };
  const done = ctx.store.run(
    "UPDATE cards SET status='answered', answer=? WHERE id=? AND status='open' AND version=?",
    JSON.stringify(answer),
    card.id,
    card.version,
  );
  if (!done.changes) return 'gone';
  enqueue(ctx, 'refresh', { id: card.id }, { once: true });
  if (draft.review) enqueue(ctx, 'sent', { id: card.id, action: index, messageId: draft.review.messageId });
  ctx.store.run('UPDATE cards SET draft=? WHERE id=?', JSON.stringify({ ...draft, review: undefined }), card.id);
  changed(ctx, card.id);
  return 'answered';
}

export function cancelReview(ctx: Context, card: LoadedCard): void {
  dropReview(ctx, card);
  saveDraft(ctx, card.id, { ...card.picks, review: undefined });
}

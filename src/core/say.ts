import type { Context } from './context.ts';
import { chunks } from './layout.ts';
import type { Origin } from './model.ts';
import { enqueue } from './queue.ts';

export interface CardRef {
  id: number;
  version: number;
}

/**
 * Queues a message to the owner, split into as many as its length needs. Each part carries the
 * head, so none is left without its source, and each belongs to the card's conversation.
 */
export function say(
  ctx: Context,
  text: string,
  options: { head?: string; replyTo?: number; replyOnEveryPart?: boolean; origin?: Origin; card?: CardRef; requireAnchor?: boolean; ahead?: boolean; pairing?: boolean; ownerSession?: number; ownerSource?: string } = {},
): number[] {
  const { head, origin, card, ahead } = options;
  return ctx.store.tx(() =>
    chunks(text, 4096 - (head ? head.length + 1 : 0)).map((chunk, i) =>
      enqueue(
        ctx,
        'text',
        {
          text: head ? `${head}\n${chunk}` : chunk,
          bold: head?.length,
          origin,
          card,
          requireAnchor: options.requireAnchor,
          ownerSession: options.ownerSession,
          ownerSource: options.ownerSource,
          pairing: options.pairing,
          ...(i === 0 ? { first: true } : {}),
          ...(i === 0 || options.replyOnEveryPart ? { replyTo: options.replyTo } : {}),
        },
        { ahead },
      ),
    ),
  );
}

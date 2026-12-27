import type { Context } from './context.ts';
import { chunks } from './layout.ts';
import type { Origin } from './model.ts';
import { enqueue } from './queue.ts';

/** Queues a message to the owner, split into as many as its length needs. */
export function say(ctx: Context, text: string, options: { head?: string; replyTo?: number; origin?: Origin; card?: number } = {}): void {
  const full = options.head ? `${options.head}\n${text}` : text;
  ctx.store.tx(() => {
    for (const [i, chunk] of chunks(full).entries()) {
      enqueue(ctx, 'text', {
        text: chunk,
        origin: options.origin,
        ...(i === 0 ? { bold: options.head?.length, replyTo: options.replyTo, card: options.card } : {}),
      });
    }
  });
}

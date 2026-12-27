import type { Context } from './context.ts';
import { errorText } from './redact.ts';
import { NetworkError, TelegramError } from './telegram.ts';

export type Lane = 'chat' | 'downloads';

/** Writes work down before it is done, so a restart finds it. Call inside the transaction that caused it. */
export function enqueue(ctx: Context, kind: string, payload: object, options: { lane?: Lane; once?: boolean } = {}): void {
  const lane = options.lane ?? 'chat';
  const body = JSON.stringify(payload);
  // Edits draw the current state when they run, so one waiting edit covers any number of changes.
  if (options.once && ctx.store.get("SELECT 1 FROM jobs WHERE kind=? AND payload=? AND status='pending'", kind, body)) return;
  ctx.store.run("INSERT INTO jobs(lane,kind,payload,status) VALUES(?,?,?,'pending')", lane, kind, body);
  queueMicrotask(() => ctx.signal.emit('job'));
}

interface Job {
  id: number;
  kind: string;
  payload: string;
  attempts: number;
  not_before: number;
}

export type Handlers = Record<string, (payload: never) => Promise<void>>;

/**
 * Runs one lane in order. A job that was being sent when the process stopped runs again:
 * Telegram offers no way to ask whether it arrived, so that one message can appear twice.
 */
export function runLane(ctx: Context, lane: Lane, handlers: Handlers, ready: () => boolean): { stop(): Promise<void> } {
  ctx.store.run("UPDATE jobs SET status='pending' WHERE lane=? AND status='sending'", lane);
  let stopped = false;
  let wake: (() => void) | undefined;
  let again = false;
  const nudge = (): void => {
    again = true;
    wake?.();
  };
  ctx.signal.on('job', nudge);

  const sleep = (milliseconds: number | undefined): Promise<void> =>
    new Promise((resolve) => {
      const timer = milliseconds === undefined ? undefined : setTimeout(done, milliseconds);
      function done(): void {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      }
      wake = done;
    });

  const loop = (async () => {
    while (!stopped) {
      again = false;
      // Without a bot and an owner there is nowhere to send; the work waits.
      if (!ready()) {
        await sleep(1000);
        continue;
      }
      const job = ctx.store.get<Job>("SELECT * FROM jobs WHERE lane=? AND status='pending' ORDER BY id LIMIT 1", lane);
      const wait = job ? job.not_before - ctx.now() : undefined;
      if (!job || (wait !== undefined && wait > 0)) {
        if (!again) await sleep(wait);
        continue;
      }
      ctx.store.run("UPDATE jobs SET status='sending' WHERE id=?", job.id);
      try {
        const handler = handlers[job.kind];
        if (!handler) throw new Error(`no handler for ${job.kind}`);
        await handler(JSON.parse(job.payload) as never);
        ctx.store.run('DELETE FROM jobs WHERE id=?', job.id);
      } catch (error) {
        const retry = error instanceof NetworkError || (error instanceof TelegramError && (error.code === 429 || error.code >= 500 || error.code === 401));
        if (retry) {
          const seconds = error instanceof TelegramError && error.retryAfter ? error.retryAfter : Math.min(2 ** job.attempts, 60);
          ctx.store.run(
            "UPDATE jobs SET status='pending', attempts=attempts+1, not_before=?, error=? WHERE id=?",
            ctx.now() + seconds * 1000,
            errorText(error),
            job.id,
          );
        } else {
          ctx.store.run("UPDATE jobs SET status='failed', error=? WHERE id=?", errorText(error), job.id);
        }
        ctx.log(`${job.kind} ${retry ? 'will be tried again' : 'failed'}: ${errorText(error)}`);
      }
    }
  })();

  return {
    async stop() {
      stopped = true;
      ctx.signal.off('job', nudge);
      wake?.();
      await loop;
    },
  };
}

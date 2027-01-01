import type { Context } from './context.ts';
import { dropStaged } from './files.ts';
import type { FileRef } from './model.ts';
import { generation } from './owner.ts';
import { errorText } from './redact.ts';
import { NetworkError, TelegramError, type Telegram } from './telegram.ts';

export type Lane = 'chat' | 'downloads' | 'speech';

/** Writes work down before it is done, so a restart finds it. Call inside the transaction that caused it. */
export function enqueue(ctx: Context, kind: string, payload: object, options: { lane?: Lane; once?: boolean; ahead?: boolean } = {}): number {
  const lane = options.lane ?? 'chat';
  const shape = payload as { id?: number; card?: { id: number }; ownerSource?: string };
  const cardId = shape.card?.id ?? (['card', 'note', 'prompt', 'review', 'sent'].includes(kind) ? shape.id : undefined);
  const source = cardId === undefined ? undefined : ctx.store.get<{ source: string }>('SELECT source FROM cards WHERE id=?', cardId)?.source;
  const grant = source === undefined ? undefined : ctx.store.meta(`owner-extension:${source}`);
  const body = JSON.stringify(grant === undefined || shape.ownerSource ? payload : { ...payload, ownerSource: source, ownerSession: Number(grant) });
  // Edits draw the current state when they run, so one waiting edit covers any number of changes.
  if (options.once) {
    const waiting = ctx.store.get<{ id: number }>("SELECT id FROM jobs WHERE kind=? AND payload=? AND status='pending'", kind, body);
    if (waiting) return waiting.id;
  }
  const { id } = ctx.store.run("INSERT INTO jobs(lane,kind,payload,status,ahead) VALUES(?,?,?,'pending',?)", lane, kind, body, Number(options.ahead ?? false));
  queueMicrotask(() => ctx.signal.emit('job'));
  return id;
}

/** One run of a queued job. */
export interface Work {
  id: number;
  /** The bot the job was claimed for; every request it makes goes through this one. */
  telegram: Telegram;
  /** False once the bot or its owner changed after the run began: what it holds belongs to the old chat. */
  current(): boolean;
  /**
   * Writes what the job achieved and that it is finished, together, so a process that dies in
   * between does not do it again. A run that is no longer current still finishes, since what it sent
   * was confirmed, but writes nothing else: that belongs to the old chat.
   */
  done(effects?: () => void): void;
}

interface Job {
  id: number;
  kind: string;
  payload: string;
  attempts: number;
  not_before: number;
}

export type Handlers = Record<string, (payload: never, work: Work) => Promise<void>>;

/** Worth another try: the network, Telegram's own trouble, or a token that may yet be replaced. */
export const retryable = (error: unknown): boolean =>
  error instanceof NetworkError || (error instanceof TelegramError && (error.code === 429 || error.code >= 500 || error.code === 401));

/** Told of a job that will never be tried again. */
export type Failed = (kind: string, payload: never, reason: string) => void;

/**
 * Runs one lane in order. A job that was being sent when the process stopped runs again:
 * Telegram offers no way to ask whether it arrived, so that one message can appear twice.
 */
export function runLane(ctx: Context, lane: Lane, handlers: Handlers, ready: () => boolean, failed: Failed, pairingOnly = false): { stop(): Promise<void> } {
  ctx.store.run("UPDATE jobs SET status='pending' WHERE lane=? AND status='sending'", lane);
  // Cancelled while being sent by a run that never settled: it is not tried again.
  ctx.store.run("UPDATE jobs SET status='failed' WHERE lane=? AND status='cancelled'", lane);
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

  const finish = (id: number): void => void ctx.store.run('DELETE FROM jobs WHERE id=?', id);
  // Only what is still marked as running: a job cancelled meanwhile stays cancelled.
  const putBack = (id: number): void => void ctx.store.run("UPDATE jobs SET status='pending' WHERE id=? AND status='sending'", id);

  /**
   * Chooses the next job and marks it running in one transaction, so another process cannot
   * disconnect or change the owner in between and have the job revived.
   */
  const claim = (): { job?: Job; begun?: number; telegram?: Telegram; wait?: number } =>
    ctx.store.tx(() => {
      // Without a bot and an owner there is nowhere to send; the work waits.
      if (!ready()) return { wait: 1000 };
      // Pairing sends its welcome without consuming another service's pending work.
      const allowed = pairingOnly ? "AND json_extract(payload,'$.pairing')=1" : '';
      const job = ctx.store.get<Job>(`SELECT * FROM jobs WHERE lane=? AND status='pending' ${allowed} ORDER BY ahead DESC, id LIMIT 1`, lane);
      if (!job) return {};
      if (job.not_before > ctx.now()) return { wait: job.not_before - ctx.now() };
      ctx.store.run("UPDATE jobs SET status='sending' WHERE id=?", job.id);
      // Another bot's token is saved only after the owner is forgotten, so the one read here fits this owner.
      return { job, begun: generation(ctx.store), telegram: ctx.connect() };
    });

  const run = async (job: Job, begun: number, telegram: Telegram): Promise<void> => {
    const payload = JSON.parse(job.payload) as { ownerSession?: number };
    if (payload.ownerSession !== undefined && payload.ownerSession !== begun) {
      finish(job.id);
      return;
    }
    const current = (): boolean => generation(ctx.store) === begun;
    const work: Work = {
      id: job.id,
      telegram,
      current,
      done: (effects) =>
        ctx.store.tx(() => {
          if (current()) effects?.();
          finish(job.id);
        }),
    };
    try {
      const handler = handlers[job.kind];
      if (!handler) throw new Error(`no handler for ${job.kind}`);
      if (current()) await handler(payload as never, work);
      ctx.store.tx(() => (current() ? finish(job.id) : putBack(job.id)));
    } catch (error) {
      const retry = retryable(error);
      const settled = ctx.store.tx(() => {
        if (!current()) {
          putBack(job.id);
          return false;
        }
        if (retry) {
          const seconds = error instanceof TelegramError && error.retryAfter ? error.retryAfter : Math.min(2 ** job.attempts, 60);
          ctx.store.run(
            "UPDATE jobs SET status='pending', attempts=attempts+1, not_before=?, error=? WHERE id=? AND status='sending'",
            ctx.now() + seconds * 1000,
            errorText(error),
            job.id,
          );
        } else {
          const marked = ctx.store.run("UPDATE jobs SET status='failed', error=? WHERE id=? AND status='sending'", errorText(error), job.id);
          if (marked.changes) failed(job.kind, JSON.parse(job.payload) as never, errorText(error));
        }
        return true;
      });
      if (settled) ctx.log(`${job.kind} ${retry ? 'will be tried again' : 'failed'}: ${errorText(error)}`);
    }
    // Still cancelled means nothing confirmed it: its reason already says that it may have arrived.
    const given = ctx.store.run("UPDATE jobs SET status='failed' WHERE id=? AND status='cancelled'", job.id);
    // Nothing reads its copies of files any more, and it is not tried again.
    if (given.changes) dropStaged((JSON.parse(job.payload) as { files?: FileRef[] }).files ?? []);
  };

  const loop = (async () => {
    while (!stopped) {
      again = false;
      const { job, begun, telegram, wait } = claim();
      if (!job) {
        if (!again) await sleep(wait);
        continue;
      }
      await run(job, begun!, telegram!);
      ctx.signal.emit('settled');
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

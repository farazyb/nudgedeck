/* The running service: listens to Telegram, works the queues and hands extensions their host. */
import { insertCard, reviseCard, closeCard } from './cards.ts';
import type { Home } from './config.ts';
import { loadCard, newSignal, view, label, type Context, type Renderer } from './context.ts';
import { deliveryJobs, markReceived } from './deliver.ts';
import type { Extension, Host, OwnerEvent, Route, Running } from './extension.ts';
import { dropPictures, keepPictures, sendFiles } from './files.ts';
import { handleUpdate, inboundJobs, take, type Listeners } from './inbound.ts';
import type { CardSpec, CardView, FileRef } from './model.ts';
import { botId } from './account.ts';
import { owner } from './owner.ts';
import { enqueue, runLane } from './queue.ts';
import { errorText, stderrLog, type Log } from './redact.ts';
import { say } from './say.ts';
import { Store } from './store.ts';
import { Telegram, TelegramError, type Message, type Update } from './telegram.ts';

export interface CoreOptions {
  home: Home;
  renderer: Renderer;
  extensions?: Extension[];
  log?: Log;
  now?: () => number;
  /** How long one request for updates waits. */
  pollSeconds?: number;
}

export const NOT_SET_UP = 'NudgeDeck has no Telegram owner yet. Run "nudgedeck setup" on the computer running it.';

/** Telegram delivers the items of an album one by one; this long without another ends it. */
const ALBUM_QUIET = 1500;

interface Listener {
  handler: (event: OwnerEvent) => Promise<void>;
  messages: boolean;
}

export class Core {
  readonly ctx: Context;
  readonly routes = new Map<string, Route>();
  private readonly options: CoreOptions;
  private readonly listening = new Map<string, Listener>();
  private readonly commands = new Map<string, { description: string; handler: (argument: string) => Promise<string | void> }>();
  private readonly abort = new AbortController();
  private running: { stop(): Promise<void> }[] = [];
  private loops: Promise<void>[] = [];
  private albumTimer?: NodeJS.Timeout;

  constructor(options: CoreOptions) {
    this.options = options;
    const { home } = options;
    const store = new Store(home.database);
    this.ctx = {
      home,
      store,
      telegram: new Telegram(() => home.token() ?? '', home.config().apiBase),
      renderer: options.renderer,
      log: options.log ?? stderrLog,
      now: options.now ?? Date.now,
      signal: newSignal(),
    };
  }

  get ready(): boolean {
    return Boolean(this.ctx.home.token() && owner(this.ctx.store));
  }

  async start(): Promise<void> {
    dropPictures(this.ctx);
    for (const extension of this.options.extensions ?? []) {
      const running = await extension.start(this.host(extension.name));
      if (running) this.running.push(running);
    }
    const listeners = this.listeners();
    const ready = (): boolean => this.ready;
    this.running.push(
      runLane(this.ctx, 'chat', deliveryJobs(this.ctx), ready),
      runLane(this.ctx, 'downloads', inboundJobs(this.ctx, listeners), ready),
    );
    this.flushAlbums(listeners, 0);
    this.loops.push(this.poll(listeners), this.dispatch());
  }

  async stop(): Promise<void> {
    this.abort.abort();
    clearTimeout(this.albumTimer);
    this.ctx.signal.emit('event');
    await Promise.all(this.running.map((r) => r.stop()));
    await Promise.all(this.loops);
    await this.ctx.renderer.close();
    this.ctx.store.close();
  }

  /** Everything one source may do. It sees and touches only its own cards. */
  host(source: string): Host {
    const ctx = this.ctx;
    const own = (id: number) => {
      const card = loadCard(ctx, id);
      return card?.source === source ? card : undefined;
    };
    const mine = (id: number) => {
      const card = own(id);
      if (!card) throw new Error(`There is no question ${id}.`);
      return card;
    };
    const prepared = (spec: CardSpec): CardSpec => {
      if (!this.ready) throw new Error(NOT_SET_UP);
      return keepPictures(ctx, spec);
    };
    return {
      ask: (spec, options) => insertCard(ctx, source, prepared(spec), options?.key),
      revise: (id, spec) => {
        mine(id);
        return reviseCard(ctx, id, prepared(spec));
      },
      close: (id, note) => {
        mine(id);
        closeCard(ctx, id, note);
      },
      card: (id): CardView | undefined => {
        const card = own(id);
        return card && view(ctx, card);
      },
      pending: (key) => {
        const row = ctx.store.get<{ id: number }>(
          "SELECT id FROM cards WHERE source=? AND key=? AND (status='open' OR (status='answered' AND delivered_at IS NULL)) ORDER BY id DESC LIMIT 1",
          source,
          key,
        );
        return row && view(ctx, loadCard(ctx, row.id)!);
      },
      changed: (id, milliseconds, signal) =>
        new Promise<void>((resolve) => {
          const done = (): void => {
            clearTimeout(timer);
            ctx.signal.off(`card:${id}`, done);
            signal?.removeEventListener('abort', done);
            this.abort.signal.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, milliseconds);
          ctx.signal.once(`card:${id}`, done);
          signal?.addEventListener('abort', done);
          this.abort.signal.addEventListener('abort', done);
          if (signal?.aborted || this.abort.signal.aborted) done();
        }),
      received: (id) => {
        mine(id);
        ctx.store.tx(() => {
          if (markReceived(ctx, id)) enqueue(ctx, 'refresh', { id }, { once: true });
        });
      },
      tell: (origin, text, options) => {
        if (!this.ready) throw new Error(NOT_SET_UP);
        const card = options?.card === undefined ? undefined : mine(options.card).id;
        const head = [label({ origin }), options?.title].filter(Boolean).join(' · ');
        say(ctx, text, { head, origin, card });
      },
      sendFiles: async (origin, paths, options) => {
        if (!this.ready) throw new Error(NOT_SET_UP);
        const card = options?.card === undefined ? undefined : mine(options.card).id;
        return sendFiles(ctx, origin, paths, { caption: options?.caption, card });
      },
      listen: (handler, options) => {
        this.listening.set(source, { handler, messages: options?.messages === true });
        ctx.signal.emit('event');
      },
      command: (name, description, handler) => {
        this.commands.set(name.toLowerCase(), { description, handler });
      },
      route: (path, handler) => {
        this.routes.set(path, handler);
      },
    };
  }

  private listeners(): Listeners {
    return {
      messages: () => [...this.listening].filter(([, l]) => l.messages).map(([source]) => source),
      hears: (source) => this.listening.has(source),
      command: (name) => this.commands.get(name)?.handler,
      describe: () => [...this.commands].map(([name, c]) => ({ name, description: c.description })),
    };
  }

  private sleep(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.abort.signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, milliseconds);
      this.abort.signal.addEventListener('abort', done);
      if (this.abort.signal.aborted) done();
    });
  }

  private async poll(listeners: Listeners): Promise<void> {
    const { ctx } = this;
    const seconds = this.options.pollSeconds ?? 50;
    let failures = 0;
    while (!this.abort.signal.aborted) {
      const token = ctx.home.token();
      if (!token) {
        await this.sleep(1000);
        continue;
      }
      // Each bot numbers its updates itself.
      const offset = `offset:${botId(token)}`;
      try {
        const updates = await ctx.telegram.call<Update[]>(
          'getUpdates',
          { offset: Number(ctx.store.meta(offset) ?? 0), timeout: seconds, allowed_updates: ['message', 'edited_message', 'callback_query'] },
          {},
          this.abort.signal,
        );
        failures = 0;
        for (const update of updates) {
          if (this.abort.signal.aborted) return;
          await this.handle(listeners, update, offset);
        }
      } catch (error) {
        if (this.abort.signal.aborted) return;
        failures += 1;
        const conflict = error instanceof TelegramError && error.code === 409;
        ctx.log(conflict ? 'Another program is listening to this bot. Only one can.' : errorText(error));
        const wait = error instanceof TelegramError && error.retryAfter ? error.retryAfter : Math.min(2 ** failures, 60);
        await this.sleep(wait * 1000);
      }
    }
  }

  /** The update's effects and the note that it was read are written together, so it is acted on once. */
  private async handle(listeners: Listeners, update: Update, offset: string): Promise<void> {
    const { ctx } = this;
    const next = String(update.update_id + 1);
    let after: (() => Promise<void>) | undefined;
    try {
      ctx.store.tx(() => {
        after = handleUpdate(ctx, listeners, update, () => this.flushAlbums(listeners, ALBUM_QUIET));
        ctx.store.setMeta(offset, next);
      });
    } catch (error) {
      // Read past it: one update that cannot be handled must not stop every later one.
      ctx.log(`an update could not be handled: ${errorText(error)}`);
      ctx.store.setMeta(offset, next);
      return;
    }
    await after?.().catch((error) => ctx.log(errorText(error)));
  }

  private flushAlbums(listeners: Listeners, delay: number): void {
    clearTimeout(this.albumTimer);
    this.albumTimer = setTimeout(() => {
      const { store, now } = this.ctx;
      const groups = store.all<{ group_id: string; at: number }>('SELECT group_id, MAX(at) AS at FROM albums GROUP BY group_id');
      let waiting = false;
      for (const group of groups) {
        if (now() - group.at < ALBUM_QUIET) {
          waiting = true;
          continue;
        }
        store.tx(() => {
          const rows = store.all<{ payload: string }>('SELECT payload FROM albums WHERE group_id=? ORDER BY message_id', group.group_id);
          take(this.ctx, listeners, rows.map((r) => JSON.parse(r.payload) as Message));
          store.run('DELETE FROM albums WHERE group_id=?', group.group_id);
        });
      }
      if (waiting) this.flushAlbums(listeners, ALBUM_QUIET);
    }, delay);
  }

  /** Hands each extension its events in order, and keeps each until the extension has taken it. */
  private async dispatch(): Promise<void> {
    const { ctx } = this;
    let wake: (() => void) | undefined;
    let again = false;
    const nudge = (): void => {
      again = true;
      wake?.();
    };
    ctx.signal.on('event', nudge);
    let failures = 0;
    while (!this.abort.signal.aborted) {
      again = false;
      let failed = false;
      for (const [source, listener] of this.listening) {
        for (;;) {
          if (this.abort.signal.aborted) break;
          const row = ctx.store.get<{ id: number; payload: string }>('SELECT id, payload FROM events WHERE source=? ORDER BY id LIMIT 1', source);
          if (!row) break;
          try {
            const event = this.event(source, JSON.parse(row.payload) as StoredEvent);
            if (event) await listener.handler(event);
            ctx.store.run('DELETE FROM events WHERE id=?', row.id);
          } catch (error) {
            ctx.log(`${source} did not take an event, it will be offered again: ${errorText(error)}`);
            failed = true;
            break;
          }
        }
      }
      if (again || this.abort.signal.aborted) continue;
      failures = failed ? failures + 1 : 0;
      await new Promise<void>((resolve) => {
        const timer = failed ? setTimeout(done, Math.min(2 ** failures, 60) * 1000) : undefined;
        function done(): void {
          clearTimeout(timer);
          wake = undefined;
          resolve();
        }
        wake = done;
      });
    }
    ctx.signal.off('event', nudge);
  }

  private event(source: string, stored: StoredEvent): OwnerEvent | undefined {
    if (stored.kind === 'message') return { kind: 'message', text: stored.text, files: stored.files };
    const card = loadCard(this.ctx, stored.card);
    if (card?.source !== source) return undefined;
    const shown = view(this.ctx, card);
    if (stored.kind === 'answer') return { kind: 'answer', card: shown };
    const reply = shown.replies.find((r) => r.id === stored.reply);
    return reply && { kind: 'reply', card: shown, reply };
  }
}

type StoredEvent =
  | { kind: 'answer'; card: number }
  | { kind: 'reply'; card: number; reply: number }
  | { kind: 'message'; text: string; files: FileRef[] };

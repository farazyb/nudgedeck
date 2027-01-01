import { insertCard, reviseCard, closeCard } from './cards.ts';
import type { Home } from './config.ts';
import { loadCard, newSignal, view, label, type Context, type Renderer } from './context.ts';
import { deliveryFailed, deliveryJobs, markReturned } from './deliver.ts';
import type { Delivery, Extension, Host, OwnerEvent, Route, Running } from './extension.ts';
import { dropPartialDownloads, dropPictures, dropUnheld, keepPictures, sendFiles } from './files.ts';
import { commandList, handleUpdate, inboundJobs, take, type Listeners, type Transcribe } from './inbound.ts';
import type { CardSpec, CardView } from './model.ts';
import { botId } from './account.ts';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import { privateDir } from './paths.ts';
import { owner, disconnects, generation } from './owner.ts';
import { enqueue, runLane } from './queue.ts';
import { errorText, stderrLog, type Log } from './redact.ts';
import { say } from './say.ts';
import { Store } from './store.ts';
import { Telegram, TelegramError, type Message, type Update } from './telegram.ts';

export interface CoreOptions {
  home: Home;
  renderer: Renderer;
  connect?: Context['connect'];
  extensions?: Extension[];
  /** The temporary bot listener may send pairing messages but must not consume service work. */
  pairingOnly?: boolean;
  transcribe?: Transcribe;
  log?: Log;
  now?: () => number;
  /** How long one request for updates waits. */
  pollSeconds?: number;
}

export const NOT_SET_UP = 'NudgeDeck has no Telegram owner yet. Run "nudgedeck setup" on the computer running it.';

/** Telegram delivers the items of an album one by one; this long without another ends it. */
const ALBUM_QUIET = 1500;

interface Listener {
  handler: (event: OwnerEvent, eventId: number) => Promise<void>;
  ownerSession?: number;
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
    const { apiBase } = home.config();
    this.ctx = {
      home,
      store,
      connect: options.connect ?? ((token = home.token() ?? '') => new Telegram(token, apiBase)),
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
    const extensions = this.options.extensions ?? [];
    if (!this.options.pairingOnly) {
      const { store } = this.ctx;
      store.tx(() => {
        for (const { key } of store.all<{ key: string }>("SELECT key FROM meta WHERE key LIKE 'owner-extension:%'")) {
          const source = key.slice('owner-extension:'.length);
          if (extensions.some((ext) => ext.name === source && ext.ownerSession === generation(store))) continue;
          // Disabling a grant discards relay jobs, not the owner's received files. Runs can only claim jobs after this transaction.
          store.run(`DELETE FROM replies WHERE pending=1 AND id IN (
            SELECT json_extract(payload,'$.target.replyId') FROM jobs WHERE kind='download' AND json_extract(payload,'$.ownerSource')=?)`, source);
          for (const { key } of store.all<{ key: string }>(`SELECT json_extract(payload,'$.pin.key') AS key
            FROM jobs WHERE kind='files' AND json_extract(payload,'$.ownerSource')=? AND json_type(payload,'$.pin.key')='text'`, source)) {
            store.setMeta(key, undefined);
          }
          store.run(`DELETE FROM jobs WHERE json_extract(payload,'$.ownerSource')=? OR (
            kind IN ('card','prompt','review','sent','note') AND json_extract(payload,'$.id') IN (SELECT id FROM cards WHERE source=?))`, source, source);
          store.run('DELETE FROM events WHERE source=?', source);
          for (const { id } of store.all<{ id: number }>("SELECT id FROM cards WHERE source=? AND status='open'", source)) {
            closeCard(this.ctx, id, 'This connection is no longer enabled.', true);
          }
          store.run("UPDATE cards SET closed_note=? WHERE source=? AND status='closed'", 'This connection is no longer enabled.', source);
        }
      });
      dropPictures(this.ctx);
      dropUnheld(this.ctx);
      dropPartialDownloads(this.ctx.home);
    }
    for (const extension of extensions) {
      if (extension.ownerSession !== undefined && generation(this.ctx.store) !== extension.ownerSession) continue;
      if (extension.ownerSession !== undefined) this.ctx.store.setMeta(`owner-extension:${extension.name}`, String(extension.ownerSession));
      const running = await extension.start(this.host(extension.name, extension.ownerSession));
      if (running) this.running.push(running);
    }
    const listeners = this.listeners();
    const ready = (): boolean => this.ready;
    const active = (source: string) => this.ctx.store.meta(`owner-extension:${source}`) === undefined ||
      extensions.some((extension) => extension.name === source && extension.ownerSession === generation(this.ctx.store));
    const failed = deliveryFailed(this.ctx, active);
    this.running.push(
      runLane(this.ctx, 'chat', { ...deliveryJobs(this.ctx, active), ...commandList(this.ctx, listeners) }, ready, failed, this.options.pairingOnly),
    );
    if (!this.options.pairingOnly) {
      const inbound = inboundJobs(this.ctx, listeners, this.abort.signal, this.options.transcribe);
      // Speech has a lane of its own, so minutes of transcription do not hold up other files and commands.
      this.running.push(runLane(this.ctx, 'downloads', inbound, ready, failed), runLane(this.ctx, 'speech', inbound, ready, failed));
      if (this.commands.size || this.ctx.store.get("SELECT 1 FROM meta WHERE key LIKE 'owner-extension:%'")) enqueue(this.ctx, 'commands', {}, { once: true });
      this.flushAlbums(listeners, 0);
      this.loops.push(this.dispatch());
    }
    this.loops.push(this.resumePolling(listeners));
  }

  /** Ends every wait, ahead of `stop`, so callers can still be answered. */
  quit(): void {
    this.abort.abort();
  }

  async stop(): Promise<void> {
    this.quit();
    clearTimeout(this.albumTimer);
    this.ctx.signal.emit('event');
    await Promise.all(this.running.map((r) => r.stop()));
    await Promise.all(this.loops);
    await this.ctx.renderer.close();
    this.ctx.store.close();
  }

  /** Everything one source may do. It sees and touches only its own cards. */
  host(source: string, ownerSession?: number): Host {
    const ctx = this.ctx;
    const available = (): boolean => this.ready && (ownerSession === undefined || generation(ctx.store) === ownerSession);
    const stateKey = (key: string) => `extension:${JSON.stringify([source, ownerSession ?? null])}:${key}`;
    const filesPath = (): string => {
      if (ownerSession === undefined || !/^[a-z][a-z0-9-]*$/.test(source)) throw new Error('This extension has no private file staging.');
      return privateDir(join(realpathSync(ctx.home.dir), 'extension-files', source, String(ownerSession)));
    };
    const own = (id: number) => {
      if (ownerSession !== undefined && !available()) return undefined;
      const card = loadCard(ctx, id);
      return card?.source === source ? card : undefined;
    };
    const mine = (id: number) => {
      const card = own(id);
      if (!card) throw new Error(`There is no question ${id}.`);
      return card;
    };
    const ref = (id: number | undefined) => (id === undefined ? undefined : { id, version: mine(id).version });
    // Checked again inside each transaction that queues: a disconnect may come from another process.
    const connected = (): void => {
      if (!available()) throw new Error(NOT_SET_UP);
    };
    const prepared = (spec: CardSpec): CardSpec => {
      connected();
      return keepPictures(ctx, ownerSession === undefined ? spec : { ...spec, externalAnswer: true }, ownerSession === undefined ? undefined : filesPath());
    };
    return {
      stopping: this.abort.signal,
      available,
      filesDirectory: filesPath,
      fileSendLimit: () => ctx.connect().sendLimit,
      state: (key) => ctx.store.meta(stateKey(key)),
      save: (key, value) => ctx.store.setMeta(stateKey(key), value),
      atomic: (work) => ctx.store.tx(work),
      ask: (spec, options) => {
        const kept = prepared(spec);
        const key = options?.key ?? (options?.once ? createHash('sha256').update(JSON.stringify(kept)).digest('hex') : undefined);
        return ctx.store.tx(() => {
          connected();
          // Whether the answer was collected does not matter: asking again must not send again.
          const asked =
            key && ctx.store.get<{ id: number }>("SELECT id FROM cards WHERE source=? AND key=? AND status<>'closed' ORDER BY id DESC LIMIT 1", source, key);
          return asked ? view(ctx, loadCard(ctx, asked.id)!) : insertCard(ctx, source, kept, key);
        });
      },
      revise: (id, spec) => {
        mine(id);
        const kept = prepared(spec);
        return ctx.store.tx(() => {
          connected();
          return reviseCard(ctx, id, kept);
        });
      },
      close: (id, note) => {
        mine(id);
        closeCard(ctx, id, note);
      },
      openCards: () => ctx.store.all<{ id: number }>("SELECT id FROM cards WHERE source=? AND status='open'", source).map(({ id }) => id),
      card: (id): CardView | undefined => {
        const card = own(id);
        return card && view(ctx, card);
      },
      changed: (id, milliseconds, signal) =>
        this.next(`card:${id}`, milliseconds, signal),
      returned: (id) => {
        mine(id);
        ctx.store.tx(() => {
          if (markReturned(ctx, id)) enqueue(ctx, 'refresh', { id }, { once: true });
        });
      },
      tell: (origin, text, options) =>
        ctx.store.tx(() => {
          connected();
          const card = ref(options?.card);
          const head = [label({ origin }), options?.title].filter(Boolean).join(' · ');
          return say(ctx, text, { head, origin, card, ownerSession, ownerSource: ownerSession === undefined ? undefined : source, replyTo: options?.replyTo, requireAnchor: options?.requireAnchor });
        }),
      sendFiles: async (origin, paths, options) => {
        // Read together, so no disconnect falls between finding the bot set up and counting.
        const { since, card } = ctx.store.tx(() => {
          connected();
          return { since: disconnects(ctx.store), card: ref(options?.card) };
        });
        return sendFiles(ctx, origin, paths, { caption: options?.caption, card, since, ownerSession, ownerSource: ownerSession === undefined ? undefined : source, extensionFiles: ownerSession === undefined ? undefined : filesPath(), key: options?.key && stateKey(`file:${options.key}`), admit: options?.admit });
      },
      delivery: (queued, milliseconds, signal) => this.delivery(queued, milliseconds, signal),
      listen: (handler, options) => {
        this.listening.set(source, { handler, messages: options?.messages === true, ownerSession });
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

  /** Resolves on the named signal, when the time runs out, when the caller goes or the service stops. */
  private next(event: string, milliseconds: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const stopping = this.abort.signal;
      const done = (): void => {
        clearTimeout(timer);
        this.ctx.signal.off(event, done);
        signal?.removeEventListener('abort', done);
        stopping.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, milliseconds);
      this.ctx.signal.once(event, done);
      signal?.addEventListener('abort', done);
      stopping.addEventListener('abort', done);
      if (signal?.aborted || stopping.aborted) done();
    });
  }

  private async delivery(queued: number[], milliseconds: number, signal?: AbortSignal): Promise<Delivery> {
    const until = Date.now() + milliseconds;
    for (;;) {
      let waiting = false;
      for (const id of queued) {
        const job = this.ctx.store.get<{ status: string; error: string | null }>('SELECT status, error FROM jobs WHERE id=?', id);
        if (job?.status === 'failed') return { state: 'failed', reason: job.error ?? 'Telegram refused it.' };
        waiting ||= Boolean(job);
      }
      if (!waiting) return { state: 'delivered' };
      if (Date.now() >= until || signal?.aborted || this.abort.signal.aborted) return { state: 'queued' };
      await this.next('settled', until - Date.now(), signal);
    }
  }

  private listeners(): Listeners {
    return {
      messages: () => [...this.listening].filter(([, l]) => l.messages && (l.ownerSession === undefined || l.ownerSession === generation(this.ctx.store))).map(([source]) => source),
      hears: (source) => this.listening.has(source),
      grant: (source) => this.listening.get(source)?.ownerSession,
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

  private async resumePolling(listeners: Listeners): Promise<void> {
    const { ctx } = this;
    if (!this.options.pairingOnly) {
      for (const { id } of ctx.store.all<{ id: number }>('SELECT id FROM pairing_updates ORDER BY id')) {
        if (this.abort.signal.aborted) return;
        const token = ctx.home.token();
        if (!token) break;
        const after = ctx.store.tx(() => {
          const row = ctx.store.get<{ payload: string }>('SELECT payload FROM pairing_updates WHERE id=?', id);
          if (!row) return;
          const after = handleUpdate(ctx, listeners, JSON.parse(row.payload) as Update, () => this.flushAlbums(listeners, ALBUM_QUIET));
          ctx.store.run('DELETE FROM pairing_updates WHERE id=?', id);
          return after;
        });
        await after?.(ctx.connect(token)).catch((error) => ctx.log(errorText(error)));
      }
    }
    await this.poll(listeners);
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
      const bot = botId(token);
      const telegram = ctx.connect(token);
      // Each bot numbers its updates itself.
      const offset = `offset:${telegram.localMode ? 'local:' : ''}${bot}`;
      try {
        const updates = await telegram.call<Update[]>(
          'getUpdates',
          { offset: Number(ctx.store.meta(offset) ?? 0), timeout: seconds, allowed_updates: ['message', 'edited_message', 'callback_query'] },
          {},
          this.abort.signal,
        );
        failures = 0;
        for (const update of updates) {
          if (this.abort.signal.aborted) return;
          await this.handle(listeners, telegram, update, offset, bot);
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
  private async handle(listeners: Listeners, telegram: Telegram, update: Update, offset: string, bot: string): Promise<void> {
    const { ctx } = this;
    const next = String(update.update_id + 1);
    let after: ReturnType<typeof handleUpdate>;
    try {
      ctx.store.tx(() => {
        // The token may have been replaced while this update was on its way; inside the transaction,
        // no new pairing can begin between this check and acting on it.
        if (botId(ctx.home.token() ?? '') !== bot) return;
        after = handleUpdate(ctx, listeners, update, () => this.flushAlbums(listeners, ALBUM_QUIET), this.options.pairingOnly);
        ctx.store.setMeta(offset, next);
      });
    } catch (error) {
      // Read past it: one update that cannot be handled must not stop every later one.
      ctx.log(`an update could not be handled: ${errorText(error)}`);
      ctx.store.setMeta(offset, next);
      return;
    }
    await after?.(telegram).catch((error) => ctx.log(errorText(error)));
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
          const rows = store.all<{ payload: string; choice: number }>('SELECT payload, choice FROM albums WHERE group_id=? ORDER BY message_id', group.group_id);
          // A new owner or a disconnect from another process may have cleared the group since it was listed.
          if (!rows.length) return;
          take(this.ctx, listeners, rows.map((r) => JSON.parse(r.payload) as Message), Math.min(...rows.map((r) => r.choice)));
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
            // Held as it was when it happened: a later version of the card is not what was answered.
            if (listener.ownerSession === undefined || listener.ownerSession === generation(ctx.store)) {
              await listener.handler(JSON.parse(row.payload) as OwnerEvent, row.id);
            }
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
}

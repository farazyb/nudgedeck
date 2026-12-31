import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Extension, Host, OwnerEvent } from '../core/extension.ts';
import type { CardView } from '../core/model.ts';
import { megabytes } from '../core/incoming.ts';
import { accepted, confirmed, NO_RESULT, ownerCommand, Refused, type Axi } from './axi.ts';
import { answersOf, fingerprint, frontCards, nativeOnly, presentation, safeText, sha, thread, NOTE_ACTION, TOOL, type AppCard } from './cards.ts';
import { attachments, verifiedFile } from './files.ts';

const NAME = 'infinitary';
const INTERVAL = 3000;
const FILE_REQUEST = 'Please attach any finished files to an Infinitary card so I can receive them in Telegram.';
const STALE = 'That card is no longer in front of you as shown. Nothing was sent.';

interface Mirror {
  remote: string;
  id: number;
  local: number;
  shown: string;
  offerId?: string;
  lifecycleId?: string;
  visible: boolean;
  messages: string[];
  accepted?: string;
  restore?: boolean;
  drain?: boolean;
}

const task = z.object({
  id: z.string(), key: z.string(), title: z.string(), status: z.string(), projectId: z.string().nullable(),
  waitingCardId: z.string().nullish(), minimizedCardId: z.string().optional(), answerNoteId: z.string().optional(),
  requiredAction: z.object({ state: z.string() }).optional(), startPolicy: z.string().optional(), activity: z.string().nullish(),
  backlogSince: z.number().optional(), firstmate: z.string().optional(),
});
const board = z.object({ tasks: z.array(task), projects: z.array(z.object({ id: z.string(), name: z.string() })) });
type Task = z.infer<typeof task>;
const conversation = z.object({ rounds: z.array(z.looseObject({ id: z.string(), at: z.number(), kind: z.string() })), more: z.boolean() });
const turn = z.object({
  kind: z.literal('message'), through: z.literal('command'), you: z.string(),
  words: z.string().optional(), reply: z.object({ text: z.string(), words: z.string().optional() }).nullable(),
});
interface Pending { reference: string; at: number; replyTo?: number }

function taskState(row: Task): string {
  const live = row.status === 'open' || row.status === 'active';
  if (row.minimizedCardId || row.answerNoteId || (live && (row.waitingCardId || ['ready', 'deferred'].includes(row.requiredAction?.state ?? '')))) return 'Waiting for you';
  if (row.status === 'done') return 'Finished';
  if (row.status === 'dropped') return 'Dropped';
  if (row.activity === 'starting' || (live && row.requiredAction)) return 'Queued';
  if (row.backlogSince !== undefined || (row.status === 'open' && row.startPolicy === 'on-request' && row.firstmate !== 'handed')) return 'Backlog';
  if (row.status === 'active' || row.firstmate === 'handed') return 'Working';
  return row.status === 'open' ? 'Queued' : row.status;
}

function words(error: unknown): string {
  return error instanceof Refused ? error.message : 'NudgeDeck could not read or confirm Infinitary’s response. Check Infinitary before trying again.';
}

export function infinitaryExtension(options: {
  ownerSession: number;
  command?: string;
  interval?: number;
}): Extension {
  return {
    name: NAME,
    ownerSession: options.ownerSession,
    async start(host) {
      let root: string | undefined;
      function staging(): string { return root ??= host.filesDirectory(); }
      if (host.available()) {
        try {
          for (const entry of await readdir(staging(), { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const folder = join(staging(), entry.name);
            if (/^(request|card)-/.test(entry.name)) await rm(folder, { recursive: true, force: true });
            else if (/^[a-f0-9]{64}$/.test(entry.name)) {
              for (const path of await readdir(folder)) if (path.startsWith('.part-')) await rm(join(folder, path), { force: true });
            }
          }
        } catch { /* Optional connection must not keep the main service from starting. */ }
      }
      const links: Map<string, Mirror> = new Map((JSON.parse(host.state('cards') ?? '[]') as Mirror[]).map((row) => [row.remote, row]));
      const save = () => host.save('cards', JSON.stringify([...links.values()]));
      const menus = new Map<number, Task[]>(JSON.parse(host.state('menus') ?? '[]') as [number, Task[]][]);
      let pending: Pending[] = JSON.parse(host.state('pending') ?? '[]') as Pending[];
      const savePending = () => host.save('pending', JSON.stringify(pending));
      let sequence: Promise<unknown> = Promise.resolve();
      function inOrder<T>(work: () => Promise<T>): Promise<T> {
        const next = sequence.then(work, work);
        sequence = next.catch(() => {});
        return next;
      }
      let client: Axi | undefined;
      const axi = () => client ??= ownerCommand(options.command, staging(), host.stopping, { current: alive, atomic: (work) => host.atomic(work) });
      let health = host.state('health');
      const notice = (message: string, local?: number) => {
        if (host.available()) host.tell(TOOL, message, { card: local !== undefined && host.card(local) ? local : undefined });
      };
      const alive = () => host.available() && !host.stopping.aborted;

      async function stillFront(app: AppCard): Promise<boolean> {
        if (!alive()) return false;
        const shown = fingerprint(app);
        const current = (await frontCards(axi())).find((row) => row.id === app.id);
        return alive() && current !== undefined && fingerprint(current) === shown;
      }

      async function sendCardFiles(app: AppCard, link: Mirror, local: CardView): Promise<void> {
        for (const file of app.files ?? []) {
          if (!alive()) return;
          const key = sha(`file\n${app.id}\n${file.id}\n${file.sha256}`);
          if (host.state(key) || host.state(`file:${key}`)) continue;
          const limit = host.fileSendLimit();
          if (file.bytes > limit) {
            // A later restart on the local Bot API can raise the limit for the same file.
            const refusal = `${key}:limit:${limit}`;
            if (!host.state(refusal)) host.atomic(() => {
              notice(`${file.name} is ${megabytes(file.bytes)}. Telegram accepts up to ${megabytes(limit)}; the file is still on the Infinitary card.`, link.id);
              host.save(refusal, 'refused');
            });
            continue;
          }
          try {
            const path = await verifiedFile(axi(), app.id, file, staging());
            try {
              if (!alive()) return;
              // Check after materialization, including the copy the outbox will use.
              await host.sendFiles(local.spec.origin, [path], { card: local.id, key, admit: () => stillFront(app) });
            } finally { await rm(path, { force: true }); }
          } catch (error) {
            if (host.stopping.aborted) return;
            if (error instanceof Refused) {
              // A temporary owner-command refusal is not a permanent file failure.
              const integrity = error.message.startsWith('The file returned') || error.message.startsWith('The card file exceeds');
              if (integrity) host.atomic(() => { notice(error.message, link.id); host.save(key, 'refused'); });
              else throw error;
            } else throw error;
          }
        }
      }

      async function show(app: AppCard, link: Mirror | undefined, project?: string): Promise<Mirror | undefined> {
        const folder = await mkdtemp(join(staging(), 'card-'));
        try {
          const spec = await presentation(axi(), app, folder, project);
          if (!(await stillFront(app))) return;
          return host.atomic(() => {
            const local = link && host.card(link.id) ? host.revise(link.id, spec) : host.ask(spec, { key: `card:${app.id}` });
            const row = { remote: app.id, id: local.id, local: local.version, shown: fingerprint(app),
              offerId: app.offerId, lifecycleId: app.lifecycleId, visible: true, messages: link?.messages ?? [] };
            links.set(app.id, row);
            save();
            return row;
          });
        } finally {
          await rm(folder, { recursive: true, force: true });
        }
      }

      async function firstMateReplies() {
        if (!pending.length || !alive()) return;
        let before: { at: number; id: string } | undefined;
        const oldest = pending.reduce((at, row) => Math.min(at, row.at), Infinity);
        while (pending.length && alive()) {
          const slice = conversation.parse(await axi().read('inf:conversation:thread', [{ before, limit: 50 }]));
          if (!alive()) return;
          host.atomic(() => {
            for (const row of slice.rounds) {
              const actual = turn.safeParse(row);
              if (!actual.success || !actual.data.reply?.text) continue;
              const found = pending.find((ask) => row.at >= ask.at && (actual.data.words ?? actual.data.you).includes(ask.reference));
              if (!found) continue;
              host.tell(TOOL, actual.data.reply.words ?? actual.data.reply.text, { title: 'First mate', replyTo: found.replyTo });
              pending = pending.filter((ask) => ask !== found);
            }
            savePending();
          });
          const last = slice.rounds.at(-1);
          if (!slice.more || !last || last.at < oldest || (before?.id === last.id && before.at === last.at)) return;
          before = { at: last.at, id: last.id };
        }
      }

      async function relayThread(link: Mirror, local: CardView): Promise<void> {
        const { messages } = thread.parse(await axi().read('inf:cards:thread', [link.remote]));
        if (!alive()) return;
        host.atomic(() => {
          for (const message of messages) {
            if (message.who === 'captain' || !message.text) continue;
            const key = String(message.id);
            if (link.messages.includes(key)) continue;
            host.tell(local.spec.origin, message.text, { card: local.id });
            link.messages.push(key);
          }
          link.drain = false;
          save();
        });
      }

      async function sync() {
        if (!alive()) return;
        const cards = await frontCards(axi());
        if (!alive()) return;
        const ids = new Set(cards.map((app) => app.id));
        for (const link of links.values()) {
          if ((!link.visible && !link.drain) || ids.has(link.remote)) continue;
          const mirrored = host.card(link.id);
          if (!link.visible) {
            if (mirrored) await relayThread(link, mirrored).catch(() => undefined);
            continue;
          }
          let ending: { ending?: { at?: number; how?: string; line?: string; label?: string; by?: string }; ended?: { at?: number; line?: string } } | null = null;
          try { ending = await axi().read('inf:cards:past', [link.remote]); } catch { /* The front listing already establishes it is not answerable. */ }
          if (!alive()) return;
          const detail: { at?: number; how?: string; line?: string; label?: string } | undefined = ending?.ended ?? ending?.ending;
          if (detail && mirrored) {
            try { await relayThread(link, mirrored); }
            catch { link.drain = true; }
          }
          if (!alive()) return;
          const details = detail && (detail.line || detail.how && (detail.how === 'chose'
            ? `Answered in Infinitary${detail.label ? `: ${detail.label}` : ''}.` : 'Closed in Infinitary.'));
          const at = detail?.at && Number.isFinite(detail.at) ? ` · ${new Date(detail.at).toLocaleString('en')}` : '';
          const line = details ? `${details}${at}` : 'This card is no longer in front of you in Infinitary.';
          host.atomic(() => {
            const local = host.card(link.id);
            if (local?.status === 'open') host.close(link.id, line);
            else if (local?.status === 'answered' && !link.accepted) notice(line, link.id);
            link.visible = false;
            save();
          });
        }
        const taskProjects = new Map<string, string>();
        if (cards.some((card) => card.taskId && !card.projects?.length && !links.get(card.id)?.visible)) {
          try {
            const reading = board.parse(await axi().read('inf:tasks:board'));
            const projects = new Map(reading.projects.map((p) => [p.id, p.name]));
            for (const row of reading.tasks) if (row.projectId && projects.has(row.projectId)) taskProjects.set(row.id, projects.get(row.projectId)!);
          } catch { /* A missing task label does not hide an otherwise readable card. */ }
        }
        for (const card of cards) {
          if (!alive()) return;
          let link = links.get(card.id);
          try {
            const shown = fingerprint(card);
            const current = link && host.card(link.id);
            if (!link?.visible || link.restore || shown !== link.shown || !current || current.closedNote === 'This connection is no longer enabled.') {
              link = await show(card, link, (card.taskId && taskProjects.get(card.taskId)) || current?.spec.origin.project);
            }
            if (!link) continue;
            const local = host.card(link.id);
            if (!local || !alive()) return;
            await sendCardFiles(card, link, local);
            await relayThread(link, local);
          } catch (error) {
            // A card that cannot be read must not stop task commands, plain messages, or other cards.
            if (!alive()) return;
            const problem = words(error);
            const key = sha(`problem\n${card.id}\n${problem}`);
            if (!host.state(key)) host.atomic(() => { notice(problem, link?.id); host.save(key, 'shown'); });
          }
        }
        await firstMateReplies();
      }

      async function taskMenu(argument: string): Promise<string | void> {
        if (!alive()) return 'Set up the bridge again from your own terminal after changing the bot or its owner.';
        try {
          const reading = board.parse(await axi().read('inf:tasks:board'));
          if (!alive()) return;
          const requested = argument.trim().toUpperCase();
          const page = /^[1-9]\d*$/.test(requested) ? Number(requested) : 1;
          const key = /^[1-9]\d*$/.test(requested) ? '' : requested;
          const matches = reading.tasks.filter((row) => !key || row.key.toUpperCase() === key);
          const tasks = matches.slice((page - 1) * 20, page * 20);
          if (!tasks.length) return requested ? 'That task is not on the Infinitary board.' : 'No tasks are on the Infinitary board.';
          // One list, not one Telegram message for every task. A named lookup opens the same controls.
          const tasksText = tasks.map((row) => {
            const project = reading.projects.find((item) => item.id === row.projectId)?.name;
            return `<li><b>${safeText(row.key)}</b> ${safeText(row.title)} · ${safeText(taskState(row))}${project ? ` · ${safeText(project)}` : ''}</li>`;
          }).join('');
          host.atomic(() => {
            // Old menus cannot remain armed once a fresh board is requested.
            for (const id of menus.keys()) {
              if (host.card(id)?.status === 'open') host.close(id, 'Use the latest Infinitary task list.');
            }
            menus.clear();
            const nextPage = matches.length > page * 20 ? `<p>Use /tasks ${page + 1} for more, or /tasks followed by a task key.</p>` : '';
            const menu = host.ask({ origin: { ...TOOL, project: 'All projects' }, title: 'Infinitary tasks', body: `<ul>${tasksText}</ul>${nextPage}<nd-question name="task"></nd-question><nd-question name="instruction"></nd-question>`,
              questions: [{ name: 'task', label: 'Which task?', kind: 'one', required: true, options: tasks.map((row) => ({ value: row.id, label: `${row.key} · ${row.title}` })) },
                { name: 'instruction', label: 'What should the task do? Add words or files for Steer.', kind: 'text' }],
              actions: [{ id: 'steer', label: 'Steer' }, { id: 'stop', label: 'Stop', danger: true }, { id: 'continue', label: 'Continue' }],
            });
            menus.set(menu.id, tasks);
            host.save('menus', JSON.stringify([...menus]));
          });
        } catch (error) { return words(error); }
      }

      async function verifyShown(event: CardView, link: Mirror): Promise<AppCard> {
        const current = (await frontCards(axi())).find((row) => row.id === link.remote);
        if (!alive() || !link.visible || !current || fingerprint(current) !== link.shown || event.version !== link.local) throw new Refused(STALE);
        return current;
      }

      async function apply(event: OwnerEvent, eventId: number) {
        if (!alive()) return;
        const journal = host.state('event');
        if (journal === `${eventId}:done`) return;
        const local = event.kind !== 'message' ? event.card.id : undefined;
        const link = [...links.values()].find((row) => row.id === local);
        const write = async <T>(send: () => Promise<T>): Promise<T> => {
          if (!alive()) throw new Refused('NudgeDeck’s owner changed. Nothing was sent.');
          host.save('event', `${eventId}:started`);
          return await send();
        };
        let note: string | undefined;
        let restore = false;
        let ask: Pending | undefined;
        try {
          if (journal === `${eventId}:started`) throw new Refused(NO_RESULT);
          if (event.kind === 'message') {
            const files = await attachments(event.files);
            // The public converse result has no ask ID. A reference in the visible note matches
            // only our own round, even if the same words were also typed in Infinitary.
            ask = { reference: `NudgeDeck reference: ${randomUUID()}`, at: Date.now(), replyTo: event.messageId };
            const added = `${FILE_REQUEST} (${ask.reference})`;
            const captions = event.files.length > 1 ? event.files.flatMap((file) => file.caption ? [`${file.name}: ${file.caption}`] : []) : [];
            const text = [event.text, captions.join('\n'), added].filter(Boolean).join('\n\n');
            if (text.length > 20_000) throw new Refused('This message is longer than Infinitary’s 20,000-character limit. Send the full text as a document.');
            const response = await write(() => {
              pending.push(ask!);
              savePending();
              return axi().send<{ ok?: boolean; text?: string }>('inf:converse', [{ text, ...files }]);
            });
            accepted(response);
            note = `Sent to your first mate. NudgeDeck added: ${added}`;
          } else if (link && event.kind === 'reply') {
            if (event.shownVersion !== link.local) throw new Refused(STALE);
            const files = await attachments(event.reply.files);
            await verifyShown(event.card, link);
            const response = await write(() => axi().send<{ refusal?: string }>('inf:cards:reply', [link.remote, { text: event.reply.text, ...files }]));
            confirmed(response);
            note = 'Reply sent to the Infinitary card’s thread.';
          } else if (link && event.kind === 'answer' && event.card.answer) {
            const answer = event.card.answer;
            if (answer.version !== link.local) throw new Refused(STALE);
            const app = await verifyShown(event.card, link);
            if (!link.offerId && !link.lifecycleId) throw new Refused('Infinitary did not provide a version for this card. Answer it in Infinitary.');
            const button = app.actions.find((choice) => choice.id === answer.action);
            const isNote = answer.action === NOTE_ACTION && !app.actions.length && Boolean(app.noteDone || app.answerDone);
            if (!button && !isNote) throw new Refused(STALE);
            if (button && nativeOnly(button)) throw new Refused('Use this button in Infinitary’s window. Nothing was sent.');
            const answers = answersOf(event.card.spec, answer.fields);
            if (isNote && (answers.some((field) => field.name !== 'anything_else' && (field.values.length || field.written)) ||
                Object.entries(answer.fields).some(([name, field]) => name !== 'anything_else' && field.files?.length))) {
              throw new Refused('This note has inputs that its Done button cannot send. Finish it in Infinitary. Nothing was sent.');
            }
            const files = await attachments(Object.values(answer.fields).flatMap((field) => field.files ?? []));
            const value = answers.length || Object.keys(files).length ? { answers, ...files } : null;
            const version = { id: `nudgedeck-${options.ownerSession}-${eventId}`, offerId: link.offerId, lifecycleId: link.lifecycleId };
            const result = await write(() => axi().send<{ refusal?: string; effect?: { target?: string } }>(
              isNote ? 'inf:cards:note-done' : 'inf:cards:act', isNote ? [link.remote, version, ...(value ? [value] : [])] : [link.remote, button!.id, 'chrome', value, version],
            ));
            if (isNote) accepted(result);
            else confirmed(result);
            if (result.effect?.target) note = `Open ${result.effect.target} in Infinitary’s window.`;
            link.accepted = link.shown;
            restore = button?.keepsOpen === true || Boolean(result.effect?.target);
          } else if (event.kind === 'answer' && event.card.answer && menus.has(event.card.id)) {
            const answer = event.card.answer;
            const chosen = menus.get(event.card.id)?.find((row) => row.id === answer.fields.task?.values[0]);
            if (!chosen) throw new Refused('Choose a task from the latest list. Nothing was sent.');
            if (answer.action === 'steer') {
              const instruction = answer.fields.instruction;
              if (!instruction?.text?.trim() && !instruction?.files?.length) throw new Refused('Add words or files to steer the task. Nothing was sent.');
              const files = await attachments(instruction.files ?? []);
              accepted(await write(() => axi().send('inf:task:steer', [chosen.id, instruction.text ?? '', files])));
              note = `Infinitary received the instruction for ${chosen.key}.`;
            } else if (answer.action === 'stop' || answer.action === 'continue') {
              if (answer.fields.instruction?.text || answer.fields.instruction?.files?.length) throw new Refused('Stop and Continue do not send instructions. Use Steer to send them.');
              accepted(await write(() => axi().send('inf:task:run', [chosen.id, `${answer.action}-task`, null])));
              note = `Infinitary accepted ${answer.action} for ${chosen.key}.`;
            }
          } else if (event.kind === 'reply' && menus.has(event.card.id)) {
            note = 'To steer a task, use the instruction field under the task list.';
          }
        } catch (error) {
          if (host.stopping.aborted) throw error;
          note = words(error);
          if (ask && error instanceof Refused) pending = pending.filter((row) => row !== ask);
          restore = event.kind === 'answer' && error instanceof Refused && note !== STALE && note !== NO_RESULT;
        }
        host.stopping.throwIfAborted();
        if (!alive()) return;
        host.atomic(() => {
          if (note) notice(note, local);
          if (event.kind === 'answer' && local !== undefined) {
            if (restore && host.card(local)?.version === event.card.version) {
              if (link) link.restore = true;
              else host.revise(local, event.card.spec);
            } else if (link && link.accepted === link.shown) host.returned(local);
          }
          save();
          savePending();
          host.save('event', `${eventId}:done`);
        });
      }

      host.listen((event, id) => inOrder(() => apply(event, id)), { messages: true });
      host.command('tasks', 'List Infinitary tasks and act on one', (argument) => inOrder(() => taskMenu(argument)));
      const loop = (async () => {
        while (!host.stopping.aborted) {
          await inOrder(async () => {
            try {
              await sync();
              if (health && alive()) host.atomic(() => { health = undefined; host.save('health', undefined); });
            } catch (error) {
              if (!alive()) return;
              const problem = words(error);
              if (health !== problem) host.atomic(() => { notice(problem); health = problem; host.save('health', problem); });
            }
          });
          await delay(options.interval ?? INTERVAL, undefined, { signal: host.stopping }).catch(() => {});
        }
      })();
      return { async stop() { await loop; await sequence; } };
    },
  };
}

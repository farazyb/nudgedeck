import { extname } from 'node:path';
import { marked } from 'marked';
import type { Delivery, Host } from '../core/extension.ts';
import type { CardSpec, CardView, FileRef, Picture, Question } from '../core/model.ts';
import { fieldWords, own } from '../core/draft.ts';
import type { AskInput, CollectInput, SendFileInput, TellInput } from './schema.ts';

const WAIT = 45;
/** How long tell and send_file wait to say whether it arrived. */
const DELIVERY_WAIT = 10_000;

interface GivenFile {
  path: string;
  name: string;
  caption?: string;
}

const given = (file: FileRef): GivenFile => ({ path: file.path, name: file.name, ...(file.caption ? { caption: file.caption } : {}) });

export interface Result {
  question_id: number;
  status: 'answered' | 'waiting' | 'closed';
  note: string;
  action?: string;
  answers?: Record<string, { question: string; answer: string; picked: string[]; written?: string; files?: GivenFile[]; default_used?: boolean }>;
  replies?: { text: string; files: GivenFile[] }[];
}

const MIME: Record<string, Picture['mime']> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

function toQuestion(input: NonNullable<AskInput['questions']>[number], name: string): Question {
  const items = input.options?.map((o) => (typeof o === 'string' ? { label: o } : o));
  const labels = new Set(items?.map((item) => item.label));
  const taken = new Set<string>();
  const options = items?.map((item, i) => {
    // The label is the value, so the answer reads as the person saw it. A repeated one is numbered,
    // with a number no other option's words or value already use.
    let value = item.label;
    for (let n = i + 1; taken.has(value) || (value !== item.label && labels.has(value)); n++) value = `${item.label} (${n})`;
    taken.add(value);
    return { ...item, value };
  });
  const fallback = input.default === undefined ? undefined : [input.default].flat();
  const unknown = options && fallback?.find((v) => !options.some((o) => o.value === v));
  if (unknown !== undefined) throw new Error(`The default "${unknown}" is not one of the options.`);
  const many = Boolean(options?.length && input.multiple);
  if (!many && fallback && fallback.length > 1) throw new Error(`"${input.question}" takes one answer, so it takes one default.`);
  if (input.required === true && fallback) throw new Error(`"${input.question}" is required, so its default would never be used. Drop one of the two.`);
  return {
    name,
    label: input.question,
    kind: options?.length ? (input.multiple ? 'many' : 'one') : 'text',
    ...(options?.length ? { options, writeIn: input.allow_write_in !== false } : {}),
    required: input.required ?? !fallback,
    ...(fallback ? { default: fallback } : {}),
  };
}

export function toSpec(input: AskInput, tool: string): CardSpec {
  let questions: Question[] = [];
  if (input.questions) {
    questions = input.questions.map((q, i) => toQuestion(q, q.name ?? `q${i + 1}`));
    if (new Set(questions.map((q) => q.name)).size !== questions.length) throw new Error('Two questions have the same name.');
  } else if (input.options?.length || !input.actions) {
    const label = input.options?.length ? (input.multiple ? 'Choose any' : 'Choose one') : 'Your answer';
    questions = [toQuestion({ ...input, question: label }, 'answer')];
  }
  // A name of our own never takes one the tool gave to another picture.
  const taken = new Set(input.pictures?.map((p) => p.name));
  const unused = (n: number): string => {
    while (taken.has(`picture${n}`)) n++;
    taken.add(`picture${n}`);
    return `picture${n}`;
  };
  const pictures = input.pictures?.map((p, i): Picture => {
    const mime = MIME[extname(p.path).toLowerCase()];
    if (!mime) throw new Error(`${p.path} is not a PNG, JPEG or WebP picture.`);
    return { name: p.name ?? unused(i + 1), mime, path: p.path, caption: p.caption };
  });
  return {
    origin: { tool, project: input.project },
    title: input.title,
    ...(input.body ? { body: marked.parse(input.body, { async: false }) } : {}),
    questions,
    ...(input.actions ? { actions: input.actions.map((a, i) => ({ id: `a${i + 1}`, label: a.label, danger: a.danger, skipsRequired: false })) } : {}),
    ...(pictures ? { pictures } : {}),
  };
}

function result(card: CardView): Result {
  const replies = card.replies.map((r) => ({ text: r.text, files: r.files.map(given) }));
  const base = { question_id: card.id, ...(replies.length ? { replies } : {}) };
  if (card.status === 'closed') return { ...base, status: 'closed', note: card.closedNote ?? 'Closed without an answer.' };
  if (!card.answer) {
    return {
      ...base,
      status: 'waiting',
      note: replies.length
        ? 'Not answered yet, but the person wrote back. Read replies, then collect again or ask a changed question.'
        : `Not answered yet. It stays on the phone; call collect with question_id ${card.id} later. Asking the same again does not send it twice.`,
    };
  }
  const answers = Object.fromEntries(
    (card.spec.questions ?? []).map((q) => {
      const field = own(card.answer!.fields, q.name) ?? { values: [] };
      return [
        q.name,
        {
          question: q.label,
          answer: fieldWords(q, field),
          picked: field.values,
          ...(field.text ? { written: field.text } : {}),
          ...(field.files?.length ? { files: field.files.map(given) } : {}),
          ...(field.defaulted ? { default_used: true } : {}),
        },
      ];
    }),
  );
  const action = card.spec.actions?.find((a) => a.id === card.answer!.action)?.label;
  return { ...base, status: 'answered', ...(action ? { action } : {}), answers, note: 'The person sent this from their phone.' };
}

const DELIVERY_NOTES = {
  delivered: 'Telegram has it.',
  queued: 'Telegram has not confirmed it yet.',
};
// What is unconfirmed may still have arrived, and so may the earlier parts of a long send.
const deliveryNote = (delivery: Delivery): string =>
  delivery.state === 'failed' ? `Telegram has not confirmed all of it. ${delivery.reason}` : DELIVERY_NOTES[delivery.state];

/** The tools' work. `tool` is who is calling; it sees only its own questions. */
export function operations(host: Host) {
  const mine = (id: number, tool: string): CardView => {
    const card = host.card(id);
    if (card?.spec.origin.tool !== tool) throw new Error(`There is no question ${id}.`);
    return card;
  };

  async function settle(id: number, seconds: number, signal?: AbortSignal): Promise<Result> {
    const until = Date.now() + seconds * 1000;
    let card = host.card(id)!;
    const heard = card.replies.length;
    const over = (): boolean => Date.now() >= until || Boolean(signal?.aborted) || host.stopping.aborted;
    // A new reply ends the wait too: the person may be asking something back.
    while (card.status === 'open' && card.replies.length === heard && !over()) {
      await host.changed(id, until - Date.now(), signal);
      card = host.card(id)!;
    }
    // Nothing is sent back to a caller that went away.
    if (card.status === 'answered' && !signal?.aborted) host.returned(id);
    return result(card);
  }

  return {
    async ask(input: AskInput, tool: string, signal?: AbortSignal): Promise<Result> {
      const card = host.ask(toSpec(input, tool), { once: true });
      const out = await settle(card.id, input.wait_seconds ?? WAIT, signal);
      if (card.answer) {
        out.note = `This was asked before and answered at ${new Date(card.answer.at).toISOString()}; nothing new was sent. To ask again, change the wording.`;
      }
      return out;
    },
    collect(input: CollectInput, tool: string, signal?: AbortSignal): Promise<Result> {
      return settle(mine(input.question_id, tool).id, input.wait_seconds ?? WAIT, signal);
    },
    async tell(input: TellInput, tool: string, signal?: AbortSignal): Promise<{ delivery: Delivery['state']; note: string }> {
      const card = input.question_id === undefined ? undefined : mine(input.question_id, tool).id;
      const queued = host.tell({ tool, project: input.project }, input.message, { title: input.title, card });
      const delivery = await host.delivery(queued, DELIVERY_WAIT, signal);
      return { delivery: delivery.state, note: deliveryNote(delivery) };
    },
    async send_file(
      input: SendFileInput,
      tool: string,
      signal?: AbortSignal,
    ): Promise<{ files: { name: string; size: number; sha256: string }[]; refused: { path: string; reason: string }[]; delivery: Delivery['state']; note: string }> {
      const card = input.question_id === undefined ? undefined : mine(input.question_id, tool).id;
      const out = await host.sendFiles({ tool, project: input.project }, input.paths, { caption: input.caption, card });
      const delivery: Delivery = out.sent.length
        ? await host.delivery(out.queued, DELIVERY_WAIT, signal)
        : { state: 'failed', reason: 'None of the files could be sent.' };
      return {
        files: out.sent.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
        refused: out.refused,
        delivery: delivery.state,
        note: out.sent.length ? deliveryNote(delivery) : 'Not delivered. None of the files could be sent.',
      };
    },
  };
}

export type Operations = ReturnType<typeof operations>;

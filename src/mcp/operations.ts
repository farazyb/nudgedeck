/* What the four tools do, through the same host every extension gets. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { marked } from 'marked';
import type { Host } from '../core/extension.ts';
import type { CardSpec, CardView, Picture, Question } from '../core/model.ts';
import { fieldWords } from '../core/draft.ts';
import type { AskInput, CollectInput, SendFileInput, TellInput } from './schema.ts';

const WAIT = 45;

export interface Result {
  question_id: number;
  status: 'answered' | 'waiting' | 'closed';
  note: string;
  action?: string;
  answers?: Record<string, { question: string; answer: string; picked: string[]; written?: string; files?: string[]; default_used?: boolean }>;
  replies?: { text: string; files: string[] }[];
}

const MIME: Record<string, Picture['mime']> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

function toQuestion(input: NonNullable<AskInput['questions']>[number], name: string): Question {
  const seen = new Set<string>();
  const options = input.options?.map((o, i) => {
    const item = typeof o === 'string' ? { label: o } : o;
    // The label is the value, so the answer reads as the person saw it.
    const value = seen.has(item.label) ? `${item.label} (${i + 1})` : item.label;
    seen.add(value);
    return { ...item, value };
  });
  const fallback = input.default === undefined ? undefined : [input.default].flat();
  const unknown = options && fallback?.find((v) => !options.some((o) => o.value === v));
  if (unknown !== undefined) throw new Error(`The default "${unknown}" is not one of the options.`);
  return {
    name,
    label: input.question,
    kind: options?.length ? (input.multiple ? 'many' : 'one') : 'text',
    ...(options?.length ? { options, writeIn: input.allow_write_in !== false } : {}),
    required: input.required !== false,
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
  const pictures = input.pictures?.map((p, i): Picture => {
    const mime = MIME[extname(p.path).toLowerCase()];
    if (!mime) throw new Error(`${p.path} is not a PNG, JPEG or WebP picture.`);
    return { name: p.name ?? `picture${i + 1}`, mime, path: p.path, caption: p.caption };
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

/** The same question from the same tool and project, so asking again finds it instead of repeating it. */
function keyOf(spec: CardSpec): string {
  const pictures = spec.pictures?.map((p) => ({ ...p, path: createHash('sha256').update(readFileSync(p.path)).digest('hex') }));
  return createHash('sha256').update(JSON.stringify({ ...spec, pictures })).digest('hex');
}

function result(card: CardView): Result {
  const replies = card.replies.map((r) => ({ text: r.text, files: r.files.map((f) => f.path) }));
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
      const field = card.answer!.fields[q.name] ?? { values: [] };
      return [
        q.name,
        {
          question: q.label,
          answer: fieldWords(q, field),
          picked: field.values,
          ...(field.text ? { written: field.text } : {}),
          ...(field.files?.length ? { files: field.files.map((f) => f.path) } : {}),
          ...(field.defaulted ? { default_used: true } : {}),
        },
      ];
    }),
  );
  const action = card.spec.actions?.find((a) => a.id === card.answer!.action)?.label;
  return { ...base, status: 'answered', ...(action ? { action } : {}), answers, note: 'The person sent this from their phone.' };
}

/** The tools' work. `tool` is who is calling; it sees only its own questions. */
export function operations(host: Host) {
  const own = (id: number, tool: string): CardView => {
    const card = host.card(id);
    if (card?.spec.origin.tool !== tool) throw new Error(`There is no question ${id}.`);
    return card;
  };

  async function settle(id: number, seconds: number, signal?: AbortSignal): Promise<Result> {
    const until = Date.now() + seconds * 1000;
    let card = host.card(id)!;
    const heard = card.replies.length;
    // A new reply ends the wait too: the person may be asking something back.
    while (card.status === 'open' && card.replies.length === heard && Date.now() < until && !signal?.aborted) {
      await host.changed(id, until - Date.now(), signal);
      card = host.card(id)!;
    }
    // A caller that went away has not received anything.
    if (card.status === 'answered' && !signal?.aborted) host.received(id);
    return result(card);
  }

  return {
    ask(input: AskInput, tool: string, signal?: AbortSignal): Promise<Result> {
      const spec = toSpec(input, tool);
      const key = keyOf(spec);
      const card = host.pending(key) ?? host.ask(spec, { key });
      return settle(card.id, input.wait_seconds ?? WAIT, signal);
    },
    collect(input: CollectInput, tool: string, signal?: AbortSignal): Promise<Result> {
      return settle(own(input.question_id, tool).id, input.wait_seconds ?? WAIT, signal);
    },
    async tell(input: TellInput, tool: string): Promise<{ sent: true; note: string }> {
      const card = input.question_id === undefined ? undefined : own(input.question_id, tool).id;
      host.tell({ tool, project: input.project }, input.message, { title: input.title, card });
      return { sent: true, note: 'Queued for the phone. It is delivered even if the phone is offline now.' };
    },
    async send_file(input: SendFileInput, tool: string): Promise<{ sent: { name: string; size: number; sha256: string }[]; refused: { path: string; reason: string }[] }> {
      const card = input.question_id === undefined ? undefined : own(input.question_id, tool).id;
      const out = await host.sendFiles({ tool, project: input.project }, input.paths, { caption: input.caption, card });
      return { sent: out.sent.map(({ name, size, sha256 }) => ({ name, size, sha256 })), refused: out.refused };
    },
  };
}

export type Operations = ReturnType<typeof operations>;

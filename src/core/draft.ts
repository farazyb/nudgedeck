import type { Action, CardSpec, FieldAnswer, FileRef, Question } from './model.ts';

/** What the owner has picked and written but not yet sent. */
export interface Draft {
  picks: Record<string, string[]>;
  written: Record<string, { text: string; files: FileRef[] }>;
  /** Per question, which of the owner's choices set it. A file can arrive after a later choice. */
  at?: Record<string, number>;
  /** Grows with every change, so a Send button can tell whether it still shows the current picks. */
  rev: number;
  /** The open review or confirmation: which button led there, and how far along it is. */
  review?: { action: number; step: 'check' | 'danger' };
}

export const emptyDraft = (): Draft => ({ picks: {}, written: {}, rev: 0 });

/** Question names come from tools, so one like "constructor" must not find what every object inherits. */
export const own = <T>(record: Record<string, T>, name: string): T | undefined => (Object.hasOwn(record, name) ? record[name] : undefined);

export const takesWriteIn = (q: Question): boolean => q.kind === 'text' || q.writeIn === true;

export const shownPicks = (q: Question, draft: Draft): string[] => own(draft.picks, q.name) ??
  (q.kind === 'many' && q.keepDefaults && !q.required ? q.default ?? [] : []);

export function pick(q: Question, draft: Draft, option: number, order: number): Draft {
  const value = q.options?.[option]?.value;
  if (value === undefined) return draft;
  const before = shownPicks(q, draft);
  const selected = before.includes(value);
  const after = q.kind === 'many' ? (selected ? before.filter((v) => v !== value) : [...before, value]) : selected ? [] : [value];
  const written = { ...draft.written };
  if (q.kind === 'one' && after.length) delete written[q.name];
  // Picks and written words sit side by side where several can be chosen, so only a single choice replaces.
  const at = q.kind === 'one' ? { ...draft.at, [q.name]: order } : draft.at;
  return { ...draft, picks: { ...draft.picks, [q.name]: after }, written, at, rev: draft.rev + 1 };
}

export function write(q: Question, draft: Draft, text: string, files: FileRef[], order: number): Draft {
  const picks = { ...draft.picks };
  if (q.kind === 'one') delete picks[q.name];
  return { ...draft, picks, written: { ...draft.written, [q.name]: { text, files } }, at: { ...draft.at, [q.name]: order }, rev: draft.rev + 1 };
}

export interface Resolved {
  fields: Record<string, FieldAnswer>;
  missing: Question[];
  /** The words of what is marked dangerous in this answer: the button, and choices picked. */
  dangers: string[];
}

/** What pressing this button would send. Only an optional question left alone takes its default. */
export function resolve(spec: CardSpec, draft: Draft, action: Action): Resolved {
  // No prototype, so a question named "__proto__" is stored like any other.
  const fields = Object.create(null) as Record<string, FieldAnswer>;
  const missing: Question[] = [];
  const dangers = action.danger ? [action.label] : [];
  for (const q of spec.questions ?? []) {
    const selected = own(draft.picks, q.name);
    const written = own(draft.written, q.name);
    const values = (written && q.kind === 'many' ? shownPicks(q, draft) : selected ?? []).filter((v) => q.options?.some((o) => o.value === v));
    if (values.length || written) {
      fields[q.name] = { values, ...(written ? { text: written.text, files: written.files } : {}) };
    } else if (!q.required && q.default?.length && !(q.kind === 'many' && selected)) {
      fields[q.name] = q.kind === 'text' ? { values: [], text: q.default.join('\n'), defaulted: true } : { values: q.default, defaulted: true };
    } else {
      fields[q.name] = { values: [], ...(q.kind === 'many' && selected === undefined ? { untouched: true } : {}) };
      if (q.required && !action.skipsRequired) missing.push(q);
    }
    for (const o of q.options ?? []) if (o.danger && fields[q.name].values.includes(o.value)) dangers.push(o.label);
  }
  return { fields, missing, dangers };
}

/** One answer in words, using the labels the owner saw. */
export function fieldWords(q: Question, field: FieldAnswer): string {
  const picked = field.values.map((v) => q.options?.find((o) => o.value === v)?.label ?? v);
  const parts = [...picked];
  if (field.text) parts.push(picked.length || q.kind !== 'text' ? `written: ${field.text}` : field.text);
  const files = field.files ?? [];
  // With one file the written words are its words; with several, each says which are its own.
  for (const file of files) parts.push(`file: ${file.name}${files.length > 1 && file.caption ? ` (${file.caption})` : ''}`);
  return parts.join('; ');
}

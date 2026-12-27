import type { Action, CardSpec, FieldAnswer, FileRef, Question } from './model.ts';

/** What the owner has picked and written but not yet sent. */
export interface Draft {
  picks: Record<string, string[]>;
  written: Record<string, { text: string; files: FileRef[] }>;
  /** Grows with every change, so a Send button can tell whether it still shows the current picks. */
  rev: number;
  /** The open review or confirmation: which button led there, and how far along it is. */
  review?: { action: number; step: 'check' | 'danger'; messageId?: number };
}

export const emptyDraft = (): Draft => ({ picks: {}, written: {}, rev: 0 });

export const takesWriteIn = (q: Question): boolean => q.kind === 'text' || q.writeIn === true;

export function pick(q: Question, draft: Draft, option: number): Draft {
  const value = q.options?.[option]?.value;
  if (value === undefined) return draft;
  const before = draft.picks[q.name] ?? [];
  const selected = before.includes(value);
  const after = q.kind === 'many' ? (selected ? before.filter((v) => v !== value) : [...before, value]) : selected ? [] : [value];
  const written = { ...draft.written };
  if (q.kind === 'one' && after.length) delete written[q.name];
  return { ...draft, picks: { ...draft.picks, [q.name]: after }, written, rev: draft.rev + 1 };
}

export function write(q: Question, draft: Draft, text: string, files: FileRef[]): Draft {
  const picks = { ...draft.picks };
  if (q.kind === 'one') delete picks[q.name];
  return { ...draft, picks, written: { ...draft.written, [q.name]: { text, files } }, rev: draft.rev + 1 };
}

export interface Resolved {
  fields: Record<string, FieldAnswer>;
  missing: Question[];
  danger: boolean;
}

/** What pressing this button would send, with defaults filled in. */
export function resolve(spec: CardSpec, draft: Draft, action: Action): Resolved {
  const fields: Record<string, FieldAnswer> = {};
  const missing: Question[] = [];
  let danger = action.danger === true;
  for (const q of spec.questions ?? []) {
    const values = (draft.picks[q.name] ?? []).filter((v) => q.options?.some((o) => o.value === v));
    const written = draft.written[q.name];
    if (values.length || written) {
      fields[q.name] = { values, ...(written ? { text: written.text, files: written.files } : {}) };
    } else if (q.default?.length) {
      fields[q.name] = q.kind === 'text' ? { values: [], text: q.default.join('\n'), defaulted: true } : { values: q.default, defaulted: true };
    } else {
      fields[q.name] = { values: [] };
      if (q.required && !action.skipsRequired) missing.push(q);
    }
    if (q.options?.some((o) => o.danger && fields[q.name].values.includes(o.value))) danger = true;
  }
  return { fields, missing, danger };
}

/** One answer in words, using the labels the owner saw. */
export function fieldWords(q: Question, field: FieldAnswer): string {
  const picked = field.values.map((v) => q.options?.find((o) => o.value === v)?.label ?? v);
  const parts = [...picked];
  if (field.text) parts.push(picked.length || q.kind !== 'text' ? `written: ${field.text}` : field.text);
  for (const file of field.files ?? []) parts.push(`file: ${file.name}`);
  return parts.join('; ');
}

import { takesWriteIn, type Draft } from './draft.ts';
import { actionsOf, type CardSpec, type Option, type Question } from './model.ts';

/** A card as it sits in the chat: pictures or text, with the places where buttons go. */
export type Block =
  | { t: 'picture'; file?: string; fileId?: string; width: number; height: number }
  | { t: 'text'; text: string }
  | { t: 'question'; name: string }
  | { t: 'details'; summary: string; blocks: Block[]; open?: boolean }
  | { t: 'actions' };

export interface Layout {
  version: number;
  /** rich: one message. pictures and text: ordinary messages, used when Telegram or the browser refuses. */
  mode: 'rich' | 'pictures' | 'text';
  blocks: Block[];
}

export interface Button {
  text: string;
  callback_data: string;
  style?: 'success' | 'primary' | 'danger';
}

const cut = (text: string, limit: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1).trimEnd()}…` : flat;
};

/** The letter an option carries in the drawing and on its button. A label that brings its own keeps it. */
export function optionKey(option: Option, index: number): { key: string; label: string } {
  const own = option.label.match(/^([A-Z]|\d{1,2})\.\s+(.*)$/s);
  if (own) return { key: own[1], label: own[2] };
  return { key: index < 26 ? String.fromCharCode(65 + index) : String(index + 1), label: option.label };
}

function questionRows(spec: CardSpec, draft: Draft, id: number, version: number, qi: number, prefix: boolean): Button[][] {
  const q = spec.questions![qi];
  const tag = prefix ? `${qi + 1}` : '';
  const picked = draft.picks[q.name] ?? [];
  const rows: Button[][] = (q.options ?? []).map((option, oi) => {
    const { key, label } = optionKey(option, oi);
    const on = picked.includes(option.value);
    const mark = q.kind === 'many' ? (on ? '☑ ' : '☐ ') : on ? '✓ ' : '';
    const short = label.split(': ')[0];
    return [{ text: `${mark}${tag}${key} · ${cut(short, 44)}`, callback_data: `p:${id}:${version}:${qi}:${oi}`, ...(on ? { style: 'success' as const } : {}) }];
  });
  if (takesWriteIn(q)) {
    const written = draft.written[q.name];
    const words = written ? written.text || written.files.map((f) => f.name).join(', ') : '';
    const idle = q.kind === 'text' ? '✎ Write your answer' : '✎ Something else';
    rows.push([
      {
        text: `${tag ? `${tag} · ` : ''}${written ? `✓ ✎ ${cut(words, 36)}` : idle}`,
        callback_data: `w:${id}:${version}:${qi}`,
        ...(written ? { style: 'success' as const } : {}),
      },
    ]);
  }
  return rows;
}

function actionRows(spec: CardSpec, id: number, version: number): Button[][] {
  return actionsOf(spec).map((action, ai) => [
    { text: cut(action.label, 60), callback_data: `a:${id}:${version}:${ai}`, ...(action.danger ? { style: 'danger' as const } : { style: 'primary' as const }) },
  ]);
}

/** The button rows that belong to a place in the card. */
export function rowsFor(block: Block, spec: CardSpec, draft: Draft, id: number, version: number, prefix = false): Button[][] {
  if (block.t === 'question') {
    const qi = (spec.questions ?? []).findIndex((q: Question) => q.name === block.name);
    return qi < 0 ? [] : questionRows(spec, draft, id, version, qi, prefix);
  }
  if (block.t === 'actions') return actionRows(spec, id, version);
  return [];
}

export type InputBlock = Record<string, unknown>;

/** The blocks of one rich message. `open` is false once the card takes no more answers. */
export function richBlocks(layout: Layout, spec: CardSpec, draft: Draft, id: number, open: boolean, footer?: string): InputBlock[] {
  const convert = (blocks: Block[]): InputBlock[] =>
    blocks.flatMap((block): InputBlock[] => {
      if (block.t === 'picture') return [{ type: 'photo', photo: { type: 'photo', media: block.fileId ?? `attach://${block.file}` } }];
      if (block.t === 'text') return [{ type: 'paragraph', text: block.text }];
      if (block.t === 'details') return [{ type: 'details', summary: block.summary, blocks: convert(block.blocks), ...(block.open ? { is_open: true } : {}) }];
      if (!open) return [];
      return rowsFor(block, spec, draft, id, layout.version).map((buttons) => ({ type: 'buttons', buttons }));
    });
  const out = convert(layout.blocks);
  if (footer) out.push({ type: 'paragraph', text: footer });
  return out;
}

/** An ordinary message of a card: what it shows and the buttons right under it. */
export interface Part {
  picture?: { file?: string; fileId?: string };
  text?: string;
  holds: Block[];
}

/** For the fallbacks: each set of buttons hangs on the message just above where it belongs. */
export function parts(layout: Layout): Part[] {
  const out: Part[] = [];
  const last = (): Part => {
    if (!out.length) out.push({ text: '…', holds: [] });
    return out[out.length - 1];
  };
  const walk = (blocks: Block[]): void => {
    for (const block of blocks) {
      if (block.t === 'picture') out.push({ picture: { file: block.file, fileId: block.fileId }, holds: [] });
      else if (block.t === 'text') {
        for (const chunk of chunks(block.text)) out.push({ text: chunk, holds: [] });
      } else if (block.t === 'details') {
        out.push({ text: block.summary, holds: [] });
        walk(block.blocks);
      } else last().holds.push(block);
    }
  };
  walk(layout.blocks);
  return out;
}

/** Telegram takes 4096 characters a message; breaks fall between lines where they can. */
export function chunks(text: string, limit = 4096): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let at = rest.lastIndexOf('\n', limit);
    if (at < limit / 2) at = rest.lastIndexOf(' ', limit);
    if (at < limit / 2) at = limit;
    // Never between the two halves of one character.
    if (/[\uD800-\uDBFF]/.test(rest[at - 1])) at -= 1;
    out.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^\n/, '');
  }
  if (rest) out.push(rest);
  return out;
}

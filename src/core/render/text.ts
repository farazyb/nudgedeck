/* A card as plain text, for when it cannot be drawn. Everything it says is kept. */
import { parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { chunks, optionKey, type Block } from '../layout.ts';
import type { CardSpec, Question } from '../model.ts';

const BREAKS = new Set(
  'address article aside blockquote caption dd details dialog div dl dt fieldset figcaption figure footer h1 h2 h3 h4 h5 h6 header hr legend li main nav ol p pre section summary table tbody tfoot thead tr ul'.split(' '),
);

const attribute = (node: Tree.Element, name: string): string | undefined => node.attrs.find((a) => a.name === name)?.value;

export function htmlToText(html: string, question: (name: string) => string): string {
  let out = '';
  const line = (): void => {
    if (out && !out.endsWith('\n')) out += '\n';
  };
  const walk = (node: Tree.ChildNode, verbatim: boolean): void => {
    if (node.nodeName === '#text') {
      const value = (node as Tree.TextNode).value;
      out += verbatim ? value : value.replace(/\s+/g, ' ');
      return;
    }
    if (!('tagName' in node)) return;
    const tag = node.tagName;
    if (tag === 'script' || tag === 'style' || tag === 'template') return;
    if (tag === 'br') {
      out += '\n';
      return;
    }
    if (tag === 'img') {
      const alt = attribute(node, 'alt');
      out += `[picture${alt ? `: ${alt}` : ''}]`;
      return;
    }
    if (tag === 'nd-question') {
      line();
      out += `${question(attribute(node, 'name') ?? '')}\n`;
      return;
    }
    const label = attribute(node, 'aria-label');
    // A drawing is described by its label; its own words follow, since they carry the figures.
    if (tag === 'svg' && label) out += `[drawing: ${label}] `;
    if (BREAKS.has(tag)) line();
    if (tag === 'li') out += '• ';
    if (tag === 'td' || tag === 'th') out += out.endsWith('\n') ? '' : ' | ';
    if (tag === 'svg') line();
    for (const child of node.childNodes) walk(child, verbatim || tag === 'pre');
    if (tag === 'text') out += ' ';
    if (BREAKS.has(tag) || tag === 'svg') line();
  };
  for (const child of parseFragment(html).childNodes) walk(child, false);
  return out
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function questionText(question: Question, number: number): string {
  const lines = [`${number}. ${question.label}${question.required ? ' (required)' : ''}${question.kind === 'many' ? ' (choose any)' : ''}`];
  for (const [i, option] of (question.options ?? []).entries()) {
    const { key, label } = optionKey(option, i);
    const tags = [option.recommended ? 'recommended' : '', option.danger ? 'asks once more' : ''].filter(Boolean).join(', ');
    lines.push(`${key} · ${label}${tags ? ` (${tags})` : ''}`);
    if (option.description) lines.push(`   ${option.description}`);
  }
  if (!question.required && question.default?.length) {
    const chosen = question.default.map((v) => question.options?.find((o) => o.value === v)?.label ?? v).join(', ');
    lines.push(`If you leave this: ${chosen}`);
  }
  return lines.join('\n');
}

export function textBlocks(spec: CardSpec): Block[] {
  const blocks: Block[] = [];
  const project = spec.origin.project ? `${spec.origin.project} · ` : '';
  const questions = spec.questions ?? [];
  const placed = new Set<string>();
  let pending = `${project}${spec.origin.tool}\n${spec.title}`;
  const flush = (): void => {
    const text = pending.trim();
    if (text) blocks.push(...chunks(text).map((chunk): Block => ({ t: 'text', text: chunk })));
    pending = '';
  };
  const place = (name: string): void => {
    const index = questions.findIndex((q) => q.name === name);
    if (index < 0 || placed.has(name)) return;
    placed.add(name);
    pending += `\n\n${questionText(questions[index], index + 1)}`;
    flush();
    blocks.push({ t: 'question', name });
  };

  // The body is split where it places questions, so each set of buttons follows its own words.
  const marker = '\u0000';
  const names: string[] = [];
  const body = htmlToText(spec.body ?? '', (name) => `${marker}${names.push(name) - 1}${marker}`);
  body.split(marker).forEach((piece, i) => {
    if (i % 2) place(names[Number(piece)]);
    else if (piece.trim()) pending += `\n\n${piece.trim()}`;
  });
  for (const picture of spec.pictures ?? []) {
    if (picture.caption && !(spec.body ?? '').includes(`nd:${picture.name}`)) pending += `\n\n[picture: ${picture.caption}]`;
  }
  for (const question of questions) place(question.name);
  flush();
  blocks.push({ t: 'actions' });
  return blocks;
}

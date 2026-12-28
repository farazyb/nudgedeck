/* A card as plain text, for when it cannot be drawn. Everything it says is kept. */
import { parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { chunks, optionKey, type Block } from '../layout.ts';
import type { CardSpec, Question } from '../model.ts';

const BREAKS = new Set(
  'address article aside blockquote caption dd details dialog div dl dt fieldset figcaption figure footer h1 h2 h3 h4 h5 h6 header hr legend li main nav ol p pre section summary table tbody tfoot thead tr ul'.split(' '),
);

const attribute = (node: Tree.Element, name: string): string | undefined => node.attrs.find((a) => a.name === name)?.value;

const textOf = (node: Tree.ChildNode): string =>
  node.nodeName === '#text' ? (node as Tree.TextNode).value : 'childNodes' in node ? node.childNodes.map(textOf).join('') : '';

/** The words under the figure this element stands in. */
function figureCaption(node: Tree.Element): string {
  for (let at = node.parentNode; at && 'tagName' in at; at = at.parentNode) {
    if (at.tagName === 'figure') return at.childNodes.filter((c) => 'tagName' in c && c.tagName === 'figcaption').map(textOf).join(' ');
  }
  return '';
}

export function htmlToText(html: string, question: (name: string) => string, picture: (name: string, around: string) => string): string {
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
      const source = attribute(node, 'src') ?? '';
      const supplied = source.startsWith('nd:') ? picture(source.slice(3), figureCaption(node)) : '';
      const words = [...new Set([alt, supplied])].filter(Boolean).join('. ');
      out += `[picture${words ? `: ${words}` : ''}]`;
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
  const described = new Set<string>();
  const body = htmlToText(
    spec.body ?? '',
    (name) => `${marker}${names.push(name) - 1}${marker}`,
    (name, around) => {
      const found = spec.pictures?.find((p) => p.name === name);
      if (!found || described.has(name)) return '';
      described.add(name);
      if (!found.caption) return found.name;
      return around.includes(found.caption) ? '' : found.caption;
    },
  );
  body.split(marker).forEach((piece, i) => {
    if (i % 2) place(names[Number(piece)]);
    else if (piece.trim()) pending += `\n\n${piece.trim()}`;
  });
  // Text cannot show a picture, so each one the body does not place is still named.
  for (const picture of spec.pictures ?? []) {
    if (!described.has(picture.name)) pending += `\n\n[picture: ${picture.caption || picture.name}]`;
  }
  for (const question of questions) place(question.name);
  flush();
  blocks.push({ t: 'actions' });
  return blocks;
}

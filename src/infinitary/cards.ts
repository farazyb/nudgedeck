import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseFragment, serialize, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { z } from 'zod';
import type { CardSpec, Picture, Question, FieldAnswer } from '../core/model.ts';
import type { Axi } from './axi.ts';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const cardFile = z.object({ id: z.string(), name: z.string(), bytes: z.number().int().positive(), sha256: digest });
export type CardFile = z.infer<typeof cardFile>;
const action = z.object({
  id: z.string().min(1), label: z.string().min(1), variant: z.string().optional(), default: z.boolean().optional(),
  keepsOpen: z.boolean().optional(), danger: z.boolean().optional(), confirmDiscard: z.boolean().optional(), effect: z.looseObject({ kind: z.string().optional(), confirm: z.boolean().optional(), integration: z.string().optional() }).optional(),
});
const card = z.object({
  id: z.string(), title: z.string(), body: z.string(), status: z.string(),
  actions: z.array(action), offerId: z.string().optional(), lifecycleId: z.string().optional(),
  minimized: z.boolean().optional(), ended: z.unknown().optional(),
  projects: z.array(z.object({ key: z.string() })).optional(), taskId: z.string().optional(),
  pictures: z.array(z.object({ id: z.string(), alt: z.string(), sha256: digest.optional() })).optional(),
  files: z.array(cardFile).optional(),
  noteDone: z.object({ label: z.string() }).optional(),
  answerDone: z.object({ label: z.string() }).optional(),
});
export type AppCard = z.infer<typeof card>;
export const TOOL = { tool: 'Infinitary', project: 'Default workspace' };
export const NOTE_ACTION = 'note-done';
export const nativeOnly = (button: z.infer<typeof action>) => button.effect?.kind === 'open';
export const sha = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');
export const fingerprint = (card: AppCard): string => sha(JSON.stringify(card));

const places = z.object({ places: z.array(z.object({ id: z.string(), place: z.object({ place: z.string() }) })) });
const placement = (snapshot: z.infer<typeof places>) => new Map(snapshot.places.map((entry) => [entry.id, entry.place.place]));

export async function cardSnapshot(axi: Pick<Axi, 'read'>) {
  // The list and the placements are separate reads. Intersect both sides of the list read so a card
  // that moved onto or off the stack during the snapshot is tried again, not posted prematurely.
  const before = placement(places.parse(await axi.read('inf:cards:places')));
  const rows = z.array(card).parse(await axi.read('inf:cards:list'));
  const after = placement(places.parse(await axi.read('inf:cards:places')));
  const cards = rows.filter((row) => row.status === 'ready' && !row.ended && !row.minimized && before.get(row.id) === 'on_stack' && after.get(row.id) === 'on_stack');
  return { cards, places: after };
}

export async function frontCards(axi: Pick<Axi, 'read'>): Promise<AppCard[]> {
  return (await cardSnapshot(axi)).cards;
}

export const thread = z.object({ messages: z.array(z.object({
  id: z.union([z.string(), z.number()]), who: z.string(), text: z.string(), at: z.number(),
})) });

const safeText = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export { safeText };

type Element = Tree.Element;
const attr = (node: Element, name: string) => node.attrs.find((item) => item.name === name)?.value;
const all = (root: Tree.ParentNode): Element[] => root.childNodes.flatMap((node) => 'tagName' in node ? [node, ...all(node)] : []);
const text = (node: Tree.ChildNode): string => node.nodeName === '#text' ? (node as Tree.TextNode).value
  : 'childNodes' in node && !('tagName' in node && ['script', 'style', 'select', 'textarea'].includes(node.tagName)) ? node.childNodes.map(text).join('') : '';
const words = (node: Tree.ChildNode | undefined) => node ? text(node).replace(/\s+/g, ' ').trim() : '';
const has = (node: Element, name: string) => attr(node, name) !== undefined;
const contains = (parent: Element, child: Element) => all(parent).includes(child);
const enabled = (control: Element): boolean => {
  for (let node: Tree.ParentNode | null = control; node && 'tagName' in node; node = node.parentNode) {
    if (has(node, 'hidden') || has(node, 'disabled') || attr(node, 'aria-hidden') === 'true') return false;
  }
  return true;
};

function form(root: Tree.DocumentFragment): Question[] {
  const nodes = all(root);
  const groups = new Map<string, Element[]>();
  for (const control of nodes) {
    const name = attr(control, 'name');
    const type = attr(control, 'type')?.toLowerCase() ?? 'text';
    if (!name || name === 'anything_else' || !enabled(control)) continue;
    if (!['textarea', 'select'].includes(control.tagName) && !(control.tagName === 'input' && ['text', 'radio', 'checkbox'].includes(type))) continue;
    const group = groups.get(name) ?? [];
    group.push(control);
    groups.set(name, group);
  }
  const label = (control: Element) => nodes.find((row) => row.tagName === 'label' && (
    (attr(control, 'id') && attr(row, 'for') === attr(control, 'id')) || contains(row, control)
  ));
  const emptied = new Set<Element>();
  const questions = [...groups].map(([name, controls]): Question => {
    const first = controls[0];
    const fieldset = nodes.filter((node) => node.tagName === 'fieldset' && contains(node, first)).at(-1);
    const select = first.tagName === 'select';
    const kind = attr(first, 'type') === 'checkbox' || (select && has(first, 'multiple')) ? 'many'
      : select || attr(first, 'type') === 'radio' ? 'one' : 'text';
    const optionsOnly = has(first, 'data-inf-options-only') || (fieldset && has(fieldset, 'data-inf-options-only'));
    const title = words(fieldset?.childNodes.find((node) => 'tagName' in node && node.tagName === 'legend')) || words(label(first)) || attr(first, 'aria-label') || name;
    const required = controls.some((control) => has(control, 'required')) || Boolean(fieldset && has(fieldset, 'data-inf-required'));
    const rows = (select ? all(first).filter((option) => option.tagName === 'option') : controls.filter((node) => attr(node, 'type') === 'radio' || attr(node, 'type') === 'checkbox'));
    const writeIn = !optionsOnly && rows.some((node) => has(node, 'data-inf-write-in') || (node.parentNode && 'tagName' in node.parentNode && has(node.parentNode, 'data-inf-write-in')));
    const choices = rows.filter((node) => enabled(node) && !has(node, 'data-inf-write-in') && !(node.parentNode && 'tagName' in node.parentNode && has(node.parentNode, 'data-inf-write-in')))
      .map((node) => {
        const caption = words(select ? node : label(node)) || attr(node, 'aria-label') || attr(node, 'value') || name;
        return {
          value: attr(node, 'value') ?? (select ? caption : 'on'), label: caption,
          recommended: has(node, 'data-inf-recommended'), selected: has(node, select ? 'selected' : 'checked'),
          danger: has(node, 'data-inf-danger') || /^always allow\b/i.test(caption),
        };
      }).filter((o) => !select || o.value !== '');
    const marked = choices.some((o) => o.recommended);
    const defaults = choices.filter((o) => marked ? o.recommended : o.selected).map((o) => o.value);
    if (!defaults.length && select && kind === 'one' && rows[0] && choices[0]?.value === attr(rows[0], 'value')) defaults.push(choices[0].value);
    const prefilled = first.tagName === 'textarea' ? first.childNodes.map(text).join('') : attr(first, 'value');
    // Keep the author's surrounding text and figures; the one question slot supplies real buttons.
    const anchor = fieldset ?? label(first) ?? first;
    const parent = anchor.parentNode;
    if (parent) {
      const slot = parseFragment(`<nd-question name="${safeText(name)}"></nd-question>`).childNodes[0];
      slot.parentNode = fieldset ?? parent;
      if (fieldset) {
        emptied.add(fieldset);
        fieldset.childNodes.push(slot);
      } else parent.childNodes.splice(parent.childNodes.indexOf(anchor), 1, slot);
    }
    const formWords = [...new Set(controls.map(label).filter((node) => node && !all(node).some((item) => item.tagName === 'figure')))] as Element[];
    const legend = fieldset?.childNodes.find((node) => 'tagName' in node && node.tagName === 'legend');
    if (legend) {
      const at = fieldset!.childNodes.indexOf(legend);
      fieldset!.childNodes.splice(at, 1);
    }
    for (const node of [...controls, ...formWords]) {
      const at = node.parentNode?.childNodes.indexOf(node) ?? -1;
      if (at >= 0) node.parentNode!.childNodes.splice(at, 1);
    }
    return {
      name, label: title, kind, writeIn, required, keepDefaults: kind === 'many',
      options: kind === 'text' ? undefined : choices.map(({ selected: _selected, ...option }) => option),
      default: kind === 'text' ? (prefilled ? [prefilled] : undefined) : kind === 'one' ? defaults.slice(0, 1) : defaults,
    };
  });
  // A browser draws a border around even an empty fieldset. Several questions can share one, so it goes last.
  for (const frame of emptied) {
    const parent = frame.parentNode!;
    for (const node of frame.childNodes) node.parentNode = parent;
    parent.childNodes.splice(parent.childNodes.indexOf(frame), 1, ...frame.childNodes);
  }
  return questions;
}

const image = z.object({ contentType: z.enum(['image/png', 'image/jpeg', 'image/webp']), data: z.base64() });

export async function presentation(axi: Pick<Axi, 'read'>, card: AppCard, folder: string, project?: string): Promise<CardSpec> {
  const root = parseFragment(card.body);
  const images = new Map<string, Picture>();
  const declared = new Map((card.pictures ?? []).map((picture) => [picture.id, picture]));
  for (const node of all(root)) {
    if (node.tagName !== 'img') continue;
    const source = node.attrs.find((a) => a.name === 'src');
    const filename = /^app-frame:\/\/images\/([^/]+\.(?:png|jpe?g|webp))$/i.exec(source?.value ?? '')?.[1];
    if (!source || !filename) continue;
    const picture = declared.get(filename) ?? declared.get(filename.replace(/\.(png|jpe?g|webp)$/i, ''));
    if (!images.has(filename) && picture) {
      try {
        const read = image.parse(await axi.read('inf:cards:picture', [filename]));
        const bytes = Buffer.from(read.data, 'base64');
        if (bytes.length <= 8 * 1024 * 1024 && (!picture.sha256 || sha(bytes) === picture.sha256)) {
          const path = join(await mkdtemp(join(folder, 'picture-')), `image.${read.contentType.split('/')[1]}`);
          await writeFile(path, bytes, { mode: 0o600 });
          images.set(filename, { name: `picture-${images.size}`, caption: picture.alt, path, mime: read.contentType });
        }
      } catch { /* The description replaces a picture that the owner command cannot read. */ }
    }
    const kept = images.get(filename);
    if (kept) source.value = `nd:${kept.name}`;
    else if (node.parentNode) {
      const caption = attr(node, 'alt') || picture?.alt;
      const fallback = parseFragment(`<p>Picture unavailable${caption ? `: ${safeText(caption)}` : '.'}</p>`).childNodes[0];
      fallback.parentNode = node.parentNode;
      node.parentNode.childNodes.splice(node.parentNode.childNodes.indexOf(node), 1, fallback);
    }
  }
  const note = card.answerDone ?? card.noteDone;
  // The static relay cannot establish which footer values executable card code will supply.
  const nativeInput = all(root).some((node) => {
    if (node.tagName === 'script') return !['application/json', 'application/ld+json'].includes(attr(node, 'type')?.trim().toLowerCase() ?? '');
    if (node.attrs.some(({ name }) => /^on[a-z]/i.test(name))) return true;
    return node.tagName === 'input' && attr(node, 'type')?.toLowerCase() === 'hidden' && Boolean(attr(node, 'name')) && !has(node, 'disabled');
  });
  const questions = card.actions.length ? form(root) : [];
  const actions = card.actions.map((a) => ({
    id: a.id, label: a.label, skipsRequired: !a.default,
    requiresDesktop: nativeInput || nativeOnly(a),
    danger: a.danger === true || a.confirmDiscard === true || a.variant === 'danger' || a.effect?.confirm === true || a.effect?.integration === 'always' || /^always allow\b/i.test(a.label),
  }));
  // The owner command does not bind note completion to the offer Telegram showed.
  if (!actions.length && note) actions.push({ id: NOTE_ACTION, label: note.label, skipsRequired: true, requiresDesktop: true, danger: false });
  return { origin: { ...TOOL, project: card.projects?.map((row) => row.key).join(', ') || project || TOOL.project }, title: card.title,
    body: serialize(root), questions, actions, pictures: [...images.values()], actionless: !actions.length };
}

interface AppAnswer {
  name: string;
  values: string[];
  changed: boolean;
  labels?: string[];
  skipped?: true;
  written?: string;
}

export function answersOf(spec: CardSpec, fields: Record<string, FieldAnswer>): AppAnswer[] {
  return (spec.questions ?? []).flatMap<AppAnswer>((q) => {
    const field = fields[q.name];
    if (!field || field.untouched) return [];
    const { values, text, defaulted } = field;
    if (!values.length && text === undefined && q.kind !== 'many') return [];
    return [{ name: q.name, values: q.kind === 'text' && text !== undefined ? [text] : values,
      ...(q.kind !== 'text' && values.length ? { labels: values.map((value) => q.options?.find((o) => o.value === value)?.label ?? value) } : {}),
      changed: !defaulted, ...(defaulted ? { skipped: true } : {}), ...(q.kind !== 'text' && text ? { written: text } : {}) }];
  });
}

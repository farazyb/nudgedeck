/*
 * Runs inside the drawing page, whose own scripts are off. It is sent there as text,
 * so it may use nothing from outside its own body.
 */
import type { Question } from '../model.ts';

export interface PageInput {
  title: string;
  tool: string;
  project?: string;
  body: string;
  questions: Question[];
  pictures: { name: string; src: string; caption?: string }[];
}

export interface Geometry {
  height: number;
  atoms: [number, number][];
  boundaries: { y: number; rank: number }[];
  /** Where the chat puts buttons. */
  questions: { name: string; y: number }[];
  details: { summary: string; from: number; to: number; open: boolean }[];
}

export async function build(input: PageInput): Promise<Geometry> {
  const doc = document.getElementById('doc')!;
  const el = (tag: string, className?: string, text?: string): HTMLElement => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  // Card content is untrusted. It is parsed where nothing runs or loads, then cleaned before it joins the page.
  const parsed = new DOMParser().parseFromString(`<!doctype html><body>${input.body}`, 'text/html');
  parsed.querySelectorAll('script,iframe,frame,frameset,object,embed,link,meta,base,applet,portal,template,noscript,audio source,track').forEach((n) => n.remove());
  const external = (value: string): boolean => !/^\s*(#|data:|nd:)/i.test(value);
  parsed.querySelectorAll('*').forEach((node) => {
    for (const attribute of [...node.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcset' || name === 'action' || name === 'formaction' || name === 'ping' || name === 'background' || name === 'poster') {
        node.removeAttribute(attribute.name);
      } else if ((name === 'href' || name === 'xlink:href' || name === 'src') && node.tagName.toLowerCase() !== 'a' && external(attribute.value)) {
        node.removeAttribute(attribute.name);
        if (name === 'src') node.setAttribute('data-nd-blocked', '');
      }
    }
  });
  const styles = [...parsed.querySelectorAll('style')];
  const content = document.createDocumentFragment();
  for (const style of styles) content.append(document.adoptNode(style));
  for (const child of [...parsed.body.childNodes]) content.append(document.adoptNode(child));

  const tab = el('div', 'nd-tab');
  if (input.project) tab.append(el('b', undefined, input.project));
  tab.append(el(input.project ? 'span' : 'b', undefined, input.tool));
  document.body.insertBefore(tab, doc);
  doc.append(el('h1', 'nd-title', input.title), content);

  // Which way the card reads follows most of its words.
  const words = doc.textContent ?? '';
  const rtl = (words.match(/[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/g) ?? []).length;
  const ltr = (words.match(/[A-Za-z\u00C0-\u024F\u0370-\u052F]/g) ?? []).length;
  if (rtl > ltr) document.body.dir = 'rtl';

  const missing = (words: string): HTMLElement => el('span', 'nd-missing', words);
  const shown = new Set<string>();
  const picture = (item: PageInput['pictures'][number]): HTMLImageElement => {
    const image = document.createElement('img');
    image.src = item.src;
    image.alt = item.caption ?? '';
    shown.add(item.name);
    return image;
  };
  doc.querySelectorAll('img').forEach((image) => {
    const source = image.getAttribute('src') ?? '';
    const named = source.startsWith('nd:') ? input.pictures.find((p) => p.name === source.slice(3)) : undefined;
    if (named) {
      image.setAttribute('src', named.src);
      shown.add(named.name);
    } else if (!source.startsWith('data:image/')) {
      image.replaceWith(missing(`Picture not shown${image.alt ? `: ${image.alt}` : ''}`));
    }
  });

  // Infinitary's demo recordings and sounds cannot play in a picture.
  doc.querySelectorAll('[data-inf-demo],[data-inf-sound]').forEach((figure) => {
    const kind = figure.hasAttribute('data-inf-demo') ? 'Demo recording' : 'Sound';
    figure.prepend(el('div', 'nd-note', `${kind}, not playable here`));
  });
  doc.querySelectorAll('canvas,video,audio,iframe,input[type=range]').forEach((node) => node.replaceWith(missing('Something here cannot be drawn')));

  doc.querySelectorAll('[data-inf-new]').forEach((node) => {
    node.prepend(el('span', 'nd-tag', 'New'));
  });

  // Wording changes: what was removed and added is marked word by word.
  doc.querySelectorAll('[data-inf-wording]').forEach((figure) => {
    const before = figure.querySelector('[data-inf-before]');
    const after = figure.querySelector('[data-inf-after]');
    if (!before || !after) return;
    const a = (before.textContent ?? '').trim().split(/(\s+)/);
    const b = (after.textContent ?? '').trim().split(/(\s+)/);
    if (a.length * b.length <= 4_000_000) {
      const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
      for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
      }
      const left: Node[] = [];
      const right: Node[] = [];
      const push = (list: Node[], tag: string | undefined, text: string): void => {
        const last = list[list.length - 1] as HTMLElement | undefined;
        if (tag && last?.nodeName === tag.toUpperCase()) last.textContent += text;
        else list.push(tag ? el(tag, undefined, text) : document.createTextNode(text));
      };
      let i = 0;
      let j = 0;
      while (i < a.length || j < b.length) {
        if (i < a.length && j < b.length && a[i] === b[j]) {
          push(left, undefined, a[i++]);
          push(right, undefined, b[j++]);
        } else if (j >= b.length || (i < a.length && table[i + 1][j] >= table[i][j + 1])) push(left, 'del', a[i++]);
        else push(right, 'ins', b[j++]);
      }
      before.replaceChildren(...left);
      after.replaceChildren(...right);
    }
    before.prepend(el('span', 'nd-wk', 'Now'));
    after.prepend(el('span', 'nd-wk', 'Proposed'));
  });

  // Every measurement below is of the final letters: a font that arrives later moves the lines.
  await Promise.all([...document.fonts].map((face) => face.load().catch(() => face)));
  await document.fonts.ready;
  await Promise.all([...document.images].map((image) => image.decode().catch(() => {})));

  // Tables become one block per row where the columns cannot sit side by side on a phone.
  const stack = (table: HTMLTableElement, levels: boolean): void => {
    const rows = [...table.rows];
    const heads = [...(rows[0]?.cells ?? [])].map((c) => (c.textContent ?? '').trim());
    const list = el('div', 'nd-stack');
    for (const row of rows.slice(1)) {
      const cells = [...row.cells];
      if (!cells.length) continue;
      const block = el('div');
      const name = el('span', 'nd-name');
      name.append(...cells[0].childNodes);
      block.append(name);
      cells.slice(1).forEach((cell, i) => {
        const line = el('div', 'nd-cell');
        line.append(el('span', 'nd-head', heads[i + 1] ?? ''));
        const value = el('span');
        const level = { high: 3, medium: 2, low: 1 }[cell.getAttribute('data-inf-level') ?? ''];
        if (levels && level) value.append(el('span', 'nd-level', '●●●'.slice(0, level) + '○○○'.slice(0, 3 - level)), ' ');
        value.append(...cell.childNodes);
        line.append(value);
        block.append(line);
      });
      list.append(block);
    }
    table.replaceWith(list);
  };
  doc.querySelectorAll('table').forEach((table) => {
    const tradeoff = table.hasAttribute('data-inf-tradeoff');
    if (tradeoff || table.scrollWidth > table.parentElement!.clientWidth + 1 || (table.rows[0]?.cells.length ?? 0) > 3) stack(table, tradeoff);
  });

  // Questions, where the body places them and otherwise after it.
  const letters = (option: { label: string }, index: number): { key: string; label: string } => {
    const own = option.label.match(/^([A-Z]|\d{1,2})\.\s+([\s\S]*)$/);
    return own ? { key: own[1], label: own[2] } : { key: index < 26 ? String.fromCharCode(65 + index) : String(index + 1), label: option.label };
  };
  const drawQuestion = (question: Question, number: number): HTMLElement => {
    const section = el('section', 'nd-q');
    section.dataset.ndQuestion = question.name;
    const head = el('div', 'nd-ql');
    const many = question.kind === 'many' ? ' · choose any' : '';
    const required = question.required ? ' · required' : '';
    head.append(el('span', 'nd-qn', `Question ${number}${many}${required}`), question.label);
    section.append(head);
    (question.options ?? []).forEach((option, i) => {
      const { key, label } = letters(option, i);
      const row = el('div', `nd-o${option.recommended ? ' nd-rec' : ''}${option.danger ? ' nd-danger' : ''}`);
      const text = el('div');
      const colon = label.indexOf(': ');
      if (colon > 0) text.append(el('b', undefined, label.slice(0, colon + 1)), label.slice(colon + 2));
      else text.append(el('b', undefined, label));
      if (option.description) text.append(el('span', 'nd-d', option.description));
      if (option.recommended) text.append(el('span', 'nd-t', 'Recommended'));
      if (option.danger) text.append(el('span', 'nd-t nd-asks', 'Asks once more'));
      row.append(el('span', 'nd-k', key), text);
      section.append(row);
    });
    if (question.default?.length) {
      const chosen = question.default.map((v) => question.options?.find((o) => o.value === v)?.label.split(': ')[0] ?? v).join(', ');
      section.append(el('div', 'nd-qfoot', `If you leave this: ${chosen}`));
    }
    return section;
  };
  const placed = new Set<string>();
  input.questions.forEach((question, i) => {
    const place = [...doc.querySelectorAll('nd-question')].find((n) => n.getAttribute('name') === question.name);
    const section = drawQuestion(question, i + 1);
    if (place && !placed.has(question.name)) place.replaceWith(section);
    else doc.append(section);
    placed.add(question.name);
  });
  doc.querySelectorAll('nd-question').forEach((n) => n.remove());

  for (const item of input.pictures) {
    if (shown.has(item.name)) continue;
    const figure = el('figure');
    figure.append(picture(item));
    if (item.caption) figure.append(el('figcaption', undefined, item.caption));
    doc.append(figure);
  }

  // The first strong words of a paragraph are the card's point; they are highlighted.
  doc.querySelector(':scope > p > strong, :scope > p > b')?.classList.add('nd-lead');

  // Folded parts are drawn open; the chat folds them again under their own name.
  doc.querySelectorAll('details').forEach((d) => (d.open = true));

  // Drawings made for a wide screen get larger labels, or are turned on their side when labels would collide.
  doc.querySelectorAll('svg').forEach((svg) => {
    if (svg.parentElement?.closest('svg')) return;
    const box = svg.viewBox.baseVal;
    const labels = [...svg.querySelectorAll('text')];
    if (!box || !box.width || !labels.length) return;
    const shapes = [...svg.querySelectorAll('path,rect,circle')].filter((g) => {
      const style = getComputedStyle(g);
      return style.fill !== 'none' || style.stroke !== 'none';
    });
    const scale = svg.getBoundingClientRect().width / box.width;
    if (!scale || scale >= 0.9) return;
    const overlaps = (): Set<string> => {
      const frame = svg.getBoundingClientRect();
      const t = labels.map((e) => e.getBoundingClientRect());
      const g = shapes.map((e) => e.getBoundingClientRect());
      const found = new Set<string>();
      t.forEach((a, i) => {
        const pad = a.height * 0.24;
        const hits = (b: DOMRect, q: number): boolean => a.left < b.right - 1 && b.left < a.right - 1 && a.top + pad < b.bottom - q && b.top + q < a.bottom - pad;
        t.forEach((b, j) => j > i && hits(b, b.height * 0.24) && found.add(`t${i}-${j}`));
        g.forEach((b, j) => hits(b, 0) && found.add(`g${i}-${j}`));
        if (a.right > frame.right + 3 || a.left < frame.left - 3) found.add(`o${i}`);
      });
      return found;
    };
    const base = overlaps();
    const own = labels.map((t) => parseFloat(getComputedStyle(t).fontSize) || 12.5);
    for (let size = 13.5; size >= 11.5; size -= 0.5) {
      labels.forEach((t) => {
        t.style.fontSize = `${size / scale}px`;
        t.style.transform = '';
      });
      let bad = [...overlaps()].filter((x) => !base.has(x));
      for (const x of bad) {
        const i = Number(x.slice(1).split('-')[0]);
        labels[i].style.transform = `translateY(${(size / scale - own[i]) * 0.8}px)`;
      }
      bad = [...overlaps()].filter((x) => !base.has(x));
      if (!bad.length) return;
    }
    labels.forEach((t, i) => {
      t.style.transform = '';
      t.style.fontSize = `${Math.max(own[i], 14)}px`;
    });
    const long = Math.min(box.width * 0.92, 690);
    const tall = (box.height * long) / box.width;
    const holder = el('div', 'nd-side');
    holder.style.height = `${long}px`;
    svg.replaceWith(holder);
    holder.append(svg);
    svg.setAttribute(
      'style',
      `position:absolute;top:0;left:50%;width:${long}px;max-width:none;height:${tall}px;transform-origin:0 0;transform:translateX(${tall / 2}px) rotate(90deg)`,
    );
  });

  await Promise.all([...document.images].map((image) => image.decode().catch(() => {})));

  // Where the drawing may be cut.
  const atoms: [number, number][] = [];
  const atom = (rect: DOMRect): void => {
    if (rect.height > 0 && rect.width > 0) atoms.push([rect.top + window.scrollY, rect.bottom + window.scrollY]);
  };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim() || node.parentElement?.closest('svg,style')) continue;
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) atom(rect);
  }
  document.querySelectorAll('svg,img,tr,.nd-o,.nd-tab,.nd-side,.nd-missing,hr').forEach((n) => atom(n.getBoundingClientRect()));

  const boundaries: Geometry['boundaries'] = [];
  const top = (n: Element): number => n.getBoundingClientRect().top + window.scrollY;
  const bottom = (n: Element): number => n.getBoundingClientRect().bottom + window.scrollY;
  doc.querySelectorAll(':scope > *, details > *').forEach((n) => boundaries.push({ y: top(n) - 2, rank: 2 }));
  doc.querySelectorAll('li,tr,.nd-o,.nd-stack > div').forEach((n) => boundaries.push({ y: top(n) - 2, rank: 1 }));
  doc.querySelectorAll('h1,h2,h3,h4,h5,.nd-ql').forEach((n) => {
    boundaries.push({ y: top(n) - 8, rank: 3 }, { y: bottom(n) + 2, rank: -1 }, { y: bottom(n) + 6, rank: -1 });
  });

  const details: Geometry['details'] = [...doc.querySelectorAll('details')].map((d) => ({
    summary: d.querySelector(':scope > summary')?.textContent?.trim() || 'More',
    from: Math.round(top(d)),
    to: Math.round(bottom(d) + 8),
    // A question must not hide behind a folded part.
    open: Boolean(d.querySelector('.nd-q')),
  }));
  const questions = [...doc.querySelectorAll<HTMLElement>('.nd-q')].map((n) => ({ name: n.dataset.ndQuestion!, y: Math.round(bottom(n) + 2) }));
  return { height: Math.ceil(document.body.getBoundingClientRect().bottom + window.scrollY), atoms, boundaries, questions, details };
}

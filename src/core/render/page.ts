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
  /** The look of card content, given again to each part of the body since outside styles do not reach in. */
  css: string;
}

export interface Geometry {
  height: number;
  atoms: [number, number][];
  boundaries: { y: number; rank: number }[];
  /** Where the chat puts buttons. */
  questions: { name: string; y: number }[];
  details: { summary: string; from: number; to: number }[];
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
  // The tool's own styles go only where its own content goes.
  const styles = [...parsed.querySelectorAll('style')].map((style) => {
    style.remove();
    return (style.textContent ?? '').replace(/:root\b/g, ':host');
  });
  const box = el('div');
  for (const child of [...parsed.body.childNodes]) box.append(document.adoptNode(child));

  const missing = (words: string): HTMLElement => el('span', 'nd-missing', words);
  const shown = new Set<string>();
  const picture = (item: PageInput['pictures'][number]): HTMLImageElement => {
    const image = document.createElement('img');
    image.src = item.src;
    image.alt = item.caption ?? item.name;
    image.dataset.ndName = item.name;
    shown.add(item.name);
    return image;
  };
  // Infinitary draws a before and after pair as one split picture. Apart, each needs its name,
  // put there before a picture that cannot be shown gives way to a note.
  box.querySelectorAll('[data-inf-compare]').forEach((figure) => {
    const pair = figure.querySelectorAll('img');
    if (pair.length === 2) pair.forEach((image, i) => image.before(el('span', 'nd-wk', ['Before', 'After'][i])));
  });
  box.querySelectorAll('img').forEach((image) => {
    const source = image.getAttribute('src') ?? '';
    const named = source.startsWith('nd:') ? input.pictures.find((p) => p.name === source.slice(3)) : undefined;
    if (named) {
      image.setAttribute('src', named.src);
      image.dataset.ndName = named.name;
      // Its caption goes under the first place it stands, unless the words there already give it.
      const said = image.closest('figure')?.querySelector('figcaption')?.textContent;
      if (named.caption && !shown.has(named.name) && !said?.includes(named.caption)) image.after(el('figcaption', undefined, named.caption));
      shown.add(named.name);
    } else if (!source.startsWith('data:image/')) {
      image.replaceWith(missing(`Picture not shown${image.alt ? `: ${image.alt}` : ''}`));
    }
  });

  // Infinitary's demo recordings and sounds cannot play in a picture.
  box.querySelectorAll('[data-inf-demo],[data-inf-sound]').forEach((figure) => {
    const kind = figure.hasAttribute('data-inf-demo') ? 'Demo recording' : 'Sound';
    figure.prepend(el('div', 'nd-note', `${kind}, not playable here`));
  });
  box.querySelectorAll('canvas,video,audio,iframe,input[type=range]').forEach((node) => node.replaceWith(missing('Something here cannot be drawn')));

  box.querySelectorAll('[data-inf-new]').forEach((node) => {
    node.prepend(el('span', 'nd-tag', 'New'));
  });

  // Wording changes: what was removed and added is marked word by word.
  box.querySelectorAll('[data-inf-wording]').forEach((figure) => {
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

  // Questions, where the body places them and otherwise after it.
  const letters = (option: { label: string }, index: number): { key: string; label: string } => {
    const own = option.label.match(/^([A-Z]|\d{1,2})\.\s+([\s\S]*)$/);
    return own ? { key: own[1], label: own[2] } : { key: index < 26 ? String.fromCharCode(65 + index) : String(index + 1), label: option.label };
  };

  // Which way a block reads follows most of its own letters.
  const reads = (words: string): 'rtl' | 'ltr' | undefined => {
    const rtl = (words.match(/[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/g) ?? []).length;
    const ltr = (words.match(/[A-Za-z\u00C0-\u024F\u0370-\u052F]/g) ?? []).length;
    return rtl || ltr ? (rtl > ltr ? 'rtl' : 'ltr') : undefined;
  };
  const turn = (node: Element, words = node.textContent ?? ''): void => {
    const direction = reads(words);
    if (direction && !node.hasAttribute('dir')) node.setAttribute('dir', direction);
  };

  const drawQuestion = (question: Question, number: number): HTMLElement => {
    const section = el('section', 'nd-q');
    const head = el('div', 'nd-ql');
    const many = question.kind === 'many' ? ' · choose any' : '';
    const required = question.required ? ' · required' : '';
    head.append(el('span', 'nd-qn', `Question ${number}${many}${required}`), question.label);
    turn(head, question.label);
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
      turn(row, `${label} ${option.description ?? ''}`);
      row.append(el('span', 'nd-k', key), text);
      section.append(row);
    });
    if (!question.required && question.default?.length) {
      const chosen = question.default.map((v) => question.options?.find((o) => o.value === v)?.label.split(': ')[0] ?? v).join(', ');
      // The words before the value are English whatever it is in; isolating the value keeps both in order.
      const foot = el('div', 'nd-qfoot', 'If you leave this: ');
      foot.dir = 'ltr';
      foot.append(el('bdi', undefined, chosen));
      if (reads(chosen) === 'rtl') foot.style.textAlign = 'right';
      section.append(foot);
    }
    return section;
  };

  const tab = el('div', 'nd-tab');
  if (input.project) tab.append(el('b', undefined, input.project));
  tab.append(el(input.project ? 'span' : 'b', undefined, input.tool));
  document.body.insertBefore(tab, doc);
  const title = el('h1', 'nd-title', input.title);
  turn(title);
  doc.append(title);

  // Each stretch of the body sits in its own shadow tree, so nothing in it can restyle, cover or pass
  // for the title, the questions or the places where buttons go. The wrapper clips what would reach out.
  const roots: ShadowRoot[] = [];
  const stretch = (content: Node): void => {
    const probe = el('div');
    probe.append(content);
    if (!probe.textContent?.trim() && !probe.querySelector('img,svg,table,hr,input,textarea,select,.nd-missing')) return;
    const wrapper = el('div', 'nd-body');
    const host = el('div');
    wrapper.append(host);
    const root = host.attachShadow({ mode: 'open' });
    for (const css of [input.css, ...styles]) root.append(el('style', undefined, css));
    root.append(...probe.childNodes);
    doc.append(wrapper);
    roots.push(root);
  };

  // A question never hides in a folded part, so one that holds a question is laid open.
  box.querySelectorAll('nd-question').forEach((place) => {
    for (let fold = place.closest('details'); fold; fold = place.closest('details')) {
      const open = el('div');
      const summary = fold.querySelector(':scope > summary');
      if (summary) {
        const head = el('p');
        head.append(el('b', undefined, summary.textContent ?? ''));
        summary.replaceWith(head);
      }
      open.append(...fold.childNodes);
      fold.replaceWith(open);
    }
  });

  const sections: { name: string; node: HTMLElement }[] = [];
  const ask = (index: number): void => {
    const node = drawQuestion(input.questions[index], index + 1);
    sections.push({ name: input.questions[index].name, node });
    doc.append(node);
  };
  const placed = new Set<number>();
  for (const place of [...box.querySelectorAll('nd-question')]) {
    const index = input.questions.findIndex((q) => q.name === place.getAttribute('name'));
    if (index < 0 || placed.has(index)) {
      place.remove();
      continue;
    }
    const before = document.createRange();
    before.setStart(box, 0);
    before.setEndBefore(place);
    stretch(before.extractContents());
    place.remove();
    placed.add(index);
    ask(index);
  }
  const rest = document.createDocumentFragment();
  rest.append(...box.childNodes);
  stretch(rest);
  input.questions.forEach((_, i) => placed.has(i) || ask(i));

  const extra = document.createDocumentFragment();
  for (const item of input.pictures) {
    if (shown.has(item.name)) continue;
    const figure = el('figure');
    figure.append(picture(item));
    if (item.caption) figure.append(el('figcaption', undefined, item.caption));
    extra.append(figure);
  }
  stretch(extra);

  /** Matches in the body's parts, which a search of the page does not enter. */
  const all = <T extends Element = HTMLElement>(selector: string): T[] => roots.flatMap((root) => [...root.querySelectorAll<T>(selector)]);

  all('p,li,h1,h2,h3,h4,h5,h6,blockquote,td,th,figcaption,caption,summary,dt,dd').forEach((node) => turn(node));
  const everything = [input.title, ...roots.map((root) => [...root.children].map((c) => (c.tagName === 'STYLE' ? '' : c.textContent)).join(' ')), ...input.questions.map((q) => q.label)];
  if (reads(everything.join(' ')) === 'rtl') document.body.dir = 'rtl';

  // Every measurement below is of the final letters: a font that arrives later moves the lines.
  const decoded = (): Promise<unknown> => Promise.all(all<HTMLImageElement>('img').map((image) => image.decode().catch(() => {})));
  await Promise.all([...document.fonts].map((face) => face.load().catch(() => face)));
  await document.fonts.ready;
  await Promise.all(
    all<HTMLImageElement>('img').map((image) =>
      image.decode().catch(() => image.replaceWith(missing(`Picture not shown: ${image.dataset.ndName ?? (image.alt || 'it cannot be read')}`))),
    ),
  );

  // Tables become one block per row where the columns cannot sit side by side on a phone.
  const stack = (table: HTMLTableElement, tradeoff: boolean): void => {
    const rows = [...table.rows];
    const first = rows[0];
    // Only a row marked as headings is one: otherwise every row, a lone one included, is data.
    const headed =
      rows.length > 1 && (tradeoff || first.parentElement?.tagName === 'THEAD' || [...first.cells].every((c) => c.tagName === 'TH'));
    const heads = headed ? [...first.cells].map((c) => (c.textContent ?? '').trim()) : [];
    const list = el('div', 'nd-stack');
    if (table.caption) {
      const caption = el('p', 'nd-caption');
      caption.append(...table.caption.childNodes);
      turn(caption);
      list.append(caption);
    }
    for (const row of rows.slice(headed ? 1 : 0)) {
      const cells = [...row.cells];
      if (!cells.length) continue;
      const block = el('div');
      if (heads[0]) block.append(el('span', 'nd-head', heads[0]));
      const name = el('span', 'nd-name');
      name.append(...cells[0].childNodes);
      block.append(name);
      cells.slice(1).forEach((cell, i) => {
        const line = el('div', heads[i + 1] ? 'nd-cell' : 'nd-cell nd-bare');
        if (heads[i + 1]) line.append(el('span', 'nd-head', heads[i + 1]));
        const value = el('span');
        const level = { high: 3, medium: 2, low: 1 }[cell.getAttribute('data-inf-level') ?? ''];
        if (tradeoff && level) value.append(el('span', 'nd-level', '●●●'.slice(0, level) + '○○○'.slice(0, 3 - level)), ' ');
        value.append(...cell.childNodes);
        line.append(value);
        block.append(line);
      });
      turn(block);
      list.append(block);
    }
    table.replaceWith(list);
  };
  all<HTMLTableElement>('table').forEach((table) => {
    const tradeoff = table.hasAttribute('data-inf-tradeoff');
    const room = (table.parentElement ?? (table.getRootNode() as ShadowRoot).host).clientWidth;
    if (table.rows.length && (tradeoff || table.scrollWidth > room + 1 || table.rows[0].cells.length > 3)) stack(table, tradeoff);
  });

  // The first strong words of a paragraph are the card's point; they are highlighted.
  const opening = roots.length ? [...roots[0].children].filter((c) => c.tagName === 'P').flatMap((c) => [...c.children]) : [];
  opening.find((c) => c.tagName === 'STRONG' || c.tagName === 'B')?.classList.add('nd-lead');

  // Folded parts are drawn open; the chat folds them again under their own name.
  all<HTMLDetailsElement>('details').forEach((d) => (d.open = true));

  // Drawings made for a wide screen get larger labels, or are turned on their side when labels would collide.
  const fit = (svg: SVGSVGElement): void => {
    if (svg.parentElement?.closest('svg')) return;
    const box = svg.viewBox.baseVal;
    const labels = [...svg.querySelectorAll('text')];
    if (!box || !box.width || !labels.length) return;
    const shapes = [...svg.querySelectorAll('path,rect,circle')].filter((g) => {
      const style = getComputedStyle(g);
      return style.fill !== 'none' || style.stroke !== 'none';
    });
    const width = svg.getBoundingClientRect().width;
    if (!width || width / box.width >= 0.9) return;
    const overlaps = (): Set<string> => {
      const frame = svg.getBoundingClientRect();
      const t = labels.map((e) => e.getBoundingClientRect());
      const g = shapes.map((e) => e.getBoundingClientRect());
      const found = new Set<string>();
      t.forEach((a, i) => {
        const pad = a.height * 0.24;
        const hits = (b: DOMRect, q: number): boolean => a.left < b.right - 1 && b.left < a.right - 1 && a.top + pad < b.bottom - q && b.top + q < a.bottom - pad;
        t.forEach((b, j) => j > i && hits(b, b.height * 0.24) && found.add(`t${i}-${j}`));
        g.forEach((b, j) => {
          // A label wholly inside a box is not the same as one crossing its edge.
          const inside =
            shapes[j].tagName !== 'path' && a.left >= b.left - 1 && a.right <= b.right + 1 && a.top + pad >= b.top - 1 && a.bottom - pad <= b.bottom + 1;
          if (hits(b, 0)) found.add(`${inside ? 'in' : 'g'}${i}-${j}`);
        });
        if (a.right > frame.right + 3 || a.left < frame.left - 3) found.add(`o${i}`);
      });
      return found;
    };
    const base = overlaps();
    /** New collisions, and labels that have left the box that held them. */
    const spoiled = (): string[] => {
      const now = overlaps();
      const left = [...base].filter((x) => x.startsWith('in') && !now.has(x)).map((x) => `g${x.slice(2)}`);
      return [...now].filter((x) => !x.startsWith('in') && !base.has(x)).concat(left);
    };
    const own = labels.map((t) => parseFloat(getComputedStyle(t).fontSize) || 12.5);
    const written = svg.getAttribute('style');
    const reset = (): void => {
      labels.forEach((t) => {
        t.style.fontSize = '';
        t.style.transform = '';
      });
      if (written === null) svg.removeAttribute('style');
      else svg.setAttribute('style', written);
    };
    /** Whether labels of a readable size fit, without new collisions, when the drawing is `across` pixels wide. */
    const readable = (across: number): boolean => {
      svg.style.width = `${across}px`;
      svg.style.maxWidth = 'none';
      const scale = across / box.width;
      for (let size = 13.5; size >= 11.5; size -= 0.5) {
        labels.forEach((t) => {
          t.style.fontSize = `${size / scale}px`;
          t.style.transform = '';
        });
        for (const x of spoiled()) {
          const i = Number(x.slice(1).split('-')[0]);
          labels[i].style.transform = `translateY(${(size / scale - own[i]) * 0.8}px)`;
        }
        if (!spoiled().length) return true;
      }
      return false;
    };
    if (readable(width)) return;
    // On its side it may be longer, but never so long that its short side passes the card's width.
    const long = Math.min(box.width * 0.92, 690, (width * box.width) / box.height);
    if (long > width && readable(long)) {
      const tall = (box.height * long) / box.width;
      const holder = el('div', 'nd-side');
      holder.style.height = `${long}px`;
      svg.replaceWith(holder);
      holder.append(svg);
      Object.assign(svg.style, {
        position: 'absolute',
        top: '0',
        left: '50%',
        height: `${tall}px`,
        transformOrigin: '0 0',
        transform: `translateX(${tall / 2}px) rotate(90deg)`,
      });
      return;
    }
    // Neither way reads, so the drawing keeps its shape and its words are set out below it.
    reset();
    const list = el('ul', 'nd-labels');
    for (const label of labels) if (label.textContent?.trim()) list.append(el('li', undefined, label.textContent.trim()));
    [...list.children].forEach((item) => turn(item));
    svg.after(list);
  };
  all<SVGSVGElement>('svg').forEach(fit);

  await decoded();

  // Where the drawing may be cut.
  const atoms: [number, number][] = [];
  const atom = (rect: DOMRect): void => {
    if (rect.height > 0 && rect.width > 0) atoms.push([rect.top + window.scrollY, rect.bottom + window.scrollY]);
  };
  const range = document.createRange();
  for (const tree of [document.body, ...roots]) {
    const walker = document.createTreeWalker(tree, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent?.trim() || node.parentElement?.closest('svg,style')) continue;
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) atom(rect);
    }
    tree.querySelectorAll('svg,img,tr,.nd-o,.nd-tab,.nd-side,.nd-missing,hr').forEach((n) => atom(n.getBoundingClientRect()));
  }

  /** The first thing drawn from `node` on: a whole picture or note, or else one line of words. */
  const firstDrawn = (node: Node | null): DOMRect | undefined => {
    for (let at = node; at; at = at.nextSibling) {
      if (at instanceof Element && at.matches('img,svg,.nd-side,.nd-missing')) return at.getBoundingClientRect();
      if (at instanceof Element) {
        const within = firstDrawn(at.firstChild);
        if (within) return within;
      } else if (at.nodeType === Node.TEXT_NODE && at.textContent?.trim()) {
        range.selectNodeContents(at);
        return range.getClientRects()[0];
      }
    }
    return undefined;
  };
  // A name put above something is never cut from it: apart, it reads as the name of what went before.
  for (const tree of [document.body, ...roots]) {
    tree.querySelectorAll('.nd-wk,.nd-tag,.nd-note,.nd-qn,.nd-caption,.nd-stack .nd-head:has(+ .nd-name)').forEach((name) => {
      const named = firstDrawn(name.nextSibling);
      if (!named) return;
      const from = name.getBoundingClientRect();
      atoms.push([from.top + window.scrollY, named.bottom + window.scrollY]);
    });
  }

  const boundaries: Geometry['boundaries'] = [];
  const top = (n: Element): number => n.getBoundingClientRect().top + window.scrollY;
  const bottom = (n: Element): number => n.getBoundingClientRect().bottom + window.scrollY;
  const blocks = [...doc.children, ...roots.flatMap((root) => [...root.children].filter((c) => c.tagName !== 'STYLE')), ...all('details > *')];
  blocks.forEach((n) => boundaries.push({ y: top(n) - 2, rank: 2 }));
  [...doc.querySelectorAll('.nd-o'), ...all('li,tr,.nd-stack > div')].forEach((n) => boundaries.push({ y: top(n) - 2, rank: 1 }));
  [...doc.querySelectorAll(':scope > h1, :scope > .nd-q > .nd-ql'), ...all('h1,h2,h3,h4,h5')].forEach((n) => {
    boundaries.push({ y: top(n) - 8, rank: 3 }, { y: bottom(n) + 2, rank: -1 }, { y: bottom(n) + 6, rank: -1 });
  });

  const details: Geometry['details'] = all('details').map((d) => ({
    summary: d.querySelector(':scope > summary')?.textContent?.trim() || 'More',
    from: Math.round(top(d)),
    to: Math.round(bottom(d) + 8),
  }));
  const questions = sections.map(({ name, node }) => ({ name, y: Math.round(bottom(node) + 2) }));
  return { height: Math.ceil(document.body.getBoundingClientRect().bottom + window.scrollY), atoms, boundaries, questions, details };
}

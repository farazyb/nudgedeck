import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'puppeteer-core';
import type { Config, Home } from '../config.ts';
import type { Renderer } from '../context.ts';
import type { Block } from '../layout.ts';
import type { CardSpec } from '../model.ts';
import { installedBrowsers, launch } from './browser.ts';
import { build, type Geometry, type PageInput } from './page.ts';
import { slices, type Atom, type Boundary } from './slices.ts';
import { CSS, SCALE, stylesheet, WIDTH } from './theme.ts';

/** Tall enough to read a long card in few pictures, short enough that Telegram shows each at full width. */
export const SLICE_HEIGHT = 640;
/** Past this a card goes as text instead. */
export const DRAW_LIMIT = 20_000;
const IDLE = 60_000;
/** A browser that will not close is left behind rather than waited for. */
const CLOSE_LIMIT = 5000;

const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

function input(spec: CardSpec): PageInput {
  return {
    title: spec.title,
    tool: spec.origin.tool,
    project: spec.origin.project,
    body: spec.body ?? '',
    questions: spec.questions ?? [],
    css: CSS,
    pictures: (spec.pictures ?? []).map((p) => ({
      name: p.name,
      caption: p.caption,
      src: `data:${p.mime};base64,${readFileSync(p.path).toString('base64')}`,
    })),
  };
}

interface Plan {
  from: number;
  to: number;
  summary: string;
  inner: Plan[];
}

/** The folded parts as a tree, so one inside another stays inside it. */
function nest(details: Geometry['details']): Plan[] {
  const top: Plan[] = [];
  const stack: Plan[] = [];
  for (const d of [...details].sort((a, b) => a.from - b.from || b.to - a.to)) {
    const node: Plan = { ...d, inner: [] };
    while (stack.length && d.from >= stack[stack.length - 1].to) stack.pop();
    const parent = stack[stack.length - 1];
    if (parent) node.to = Math.min(node.to, parent.to);
    (parent ? parent.inner : top).push(node);
    stack.push(node);
  }
  return top;
}

export class BrowserRenderer implements Renderer {
  private readonly home: Pick<Home, 'config'>;
  private readonly limit: number;
  private browser?: Promise<Browser>;
  private idle?: NodeJS.Timeout;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(home: Pick<Home, 'config'>, limit = DRAW_LIMIT) {
    this.home = home;
    this.limit = limit;
  }

  private executable(): string {
    const chosen = this.home.config().browserPath ?? installedBrowsers()[0];
    if (!chosen) throw new Error('No browser is set up to draw cards. Run "nudgedeck setup".');
    return chosen;
  }

  private open(): Promise<Browser> {
    if (this.browser) return this.browser;
    // Only the browser still in use is forgotten: a dropped one may end long after its successor began.
    const forget = (): void => {
      if (this.browser === opening) this.browser = undefined;
    };
    const opening: Promise<Browser> = launch(this.executable()).then(
      (browser) => {
        browser.once('disconnected', forget);
        return browser;
      },
      (error) => {
        forget();
        throw error;
      },
    );
    this.browser = opening;
    return opening;
  }

  draw(spec: CardSpec, folder: string, theme: Config['theme']): Promise<Block[]> {
    // One card at a time keeps memory small.
    const work = this.queue.then(() => this.limited(spec, folder, theme));
    this.queue = work.catch(() => {});
    return work;
  }

  private async limited(spec: CardSpec, folder: string, theme: Config['theme']): Promise<Block[]> {
    clearTimeout(this.idle);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('drawing took too long')), this.limit);
    });
    // Drawn aside, so work that outlasts its time cannot write over a later drawing of the card.
    const aside = `${folder}.${randomUUID()}`;
    const work = this.render(spec, aside, theme);
    try {
      const blocks = await Promise.race([work, late]);
      rmSync(folder, { recursive: true, force: true });
      renameSync(aside, folder);
      return blocks;
    } catch (error) {
      // A browser that hung or died is not reused, and nothing waits for it to go.
      void this.close();
      void work.catch(() => {}).finally(() => rmSync(aside, { recursive: true, force: true }));
      throw error;
    } finally {
      clearTimeout(timer);
      this.idle = setTimeout(() => void this.close(), IDLE);
      this.idle.unref();
    }
  }

  private async render(spec: CardSpec, folder: string, theme: Config['theme']): Promise<Block[]> {
    const browser = await this.open();
    const page = await browser.newPage();
    try {
      const geometry = await load(page, spec, theme);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      return await compose(page, geometry, folder);
    } finally {
      await page.close().catch(() => {});
    }
  }

  async close(): Promise<void> {
    clearTimeout(this.idle);
    const browser = this.browser;
    this.browser = undefined;
    if (!browser) return;
    const closed = browser.then((b) => b.close()).catch(() => {});
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, CLOSE_LIMIT).unref())]);
  }
}

/** Lays the card out in the page, ready to be photographed. */
export async function load(page: Page, spec: CardSpec, theme: Config['theme']): Promise<Geometry> {
  await prepare(page);
  await page.setContent(
    `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}"><style>${stylesheet(theme)}</style></head><body><div id="doc"></div></body></html>`,
  );
  return page.evaluate(build, input(spec));
}

/** The page runs no scripts of its own and reaches no network or file. */
async function prepare(page: Page): Promise<void> {
  await page.setJavaScriptEnabled(false);
  await page.setViewport({ width: WIDTH, height: 800, deviceScaleFactor: SCALE });
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    if (request.url().startsWith('data:')) void request.continue();
    else void request.abort();
  });
}

async function compose(page: Page, geometry: Geometry, folder: string): Promise<Block[]> {
  const atoms = geometry.atoms as Atom[];
  const boundaries: Boundary[] = geometry.boundaries;
  // Buttons with nothing drawn after them go under the whole drawing, so the card keeps its lower edge.
  const marks = geometry.questions.map((q) => (atoms.some(([top]) => top >= q.y) ? q : { ...q, y: geometry.height })).sort((a, b) => a.y - b.y);
  let count = 0;

  async function pictures(from: number, to: number): Promise<Block[]> {
    const out: Block[] = [];
    for (const span of slices(from, to, atoms, boundaries, SLICE_HEIGHT)) {
      const file = `${++count}.png`;
      const height = span.to - span.from;
      await page.screenshot({
        path: join(folder, file) as `${string}.png`,
        clip: { x: 0, y: span.from, width: WIDTH, height },
        captureBeyondViewport: true,
      });
      out.push({ t: 'picture', file, width: WIDTH * SCALE, height: height * SCALE });
    }
    return out;
  }

  /** A range of the drawing: pictures, broken where buttons or folded parts go. */
  async function range(from: number, to: number, folded: Plan[]): Promise<Block[]> {
    const out: Block[] = [];
    let at = from;
    const stops = [
      ...marks.filter((m) => m.y > from && m.y <= to && !folded.some((f) => m.y > f.from && m.y <= f.to)).map((m) => ({ y: m.y, mark: m, part: undefined as Plan | undefined })),
      ...folded.map((part) => ({ y: part.from, mark: undefined, part })),
    ].sort((a, b) => a.y - b.y);
    for (const stop of stops) {
      out.push(...(await pictures(at, stop.y)));
      if (stop.mark) {
        out.push({ t: 'question', name: stop.mark.name });
        at = stop.y;
      } else {
        const part = stop.part!;
        const blocks = await range(part.from, part.to, part.inner);
        out.push({ t: 'details', summary: part.summary, blocks });
        at = part.to;
      }
    }
    out.push(...(await pictures(at, to)));
    return out;
  }

  const blocks = await range(0, geometry.height, nest(geometry.details));
  blocks.push({ t: 'actions' });
  return blocks;
}

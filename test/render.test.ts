import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { PNG } from 'pngjs';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import { Home } from '../src/core/config.ts';
import type { Block } from '../src/core/layout.ts';
import type { CardSpec } from '../src/core/model.ts';
import { installedBrowsers, launch } from '../src/core/render/browser.ts';
import { BrowserRenderer, load, SLICE_HEIGHT } from '../src/core/render/renderer.ts';
import { cuts, slices } from '../src/core/render/slices.ts';
import { textBlocks } from '../src/core/render/text.ts';
import { THEMES } from '../src/core/render/theme.ts';

const folder = mkdtempSync(join(tmpdir(), 'nudgedeck-render-'));
const renderer = new BrowserRenderer(new Home(folder));
let browser: Browser;

before(async () => {
  browser = await launch(installedBrowsers()[0]);
});
after(async () => {
  await browser.close();
  await renderer.close();
  rmSync(folder, { recursive: true, force: true });
});

const origin = { tool: 'claude-code', project: 'recipe-box' };

async function open(spec: CardSpec, on = browser) {
  const page = await on.newPage();
  const geometry = await load(page, spec, 'light');
  return { page, geometry };
}

/** What the card shows, its separate body parts included, which the page's own text leaves out. */
function shownText(): string {
  const read = (node: Element | ShadowRoot): string =>
    [...node.children]
      .filter((child) => child.tagName !== 'STYLE')
      .map((child) => {
        if (child.shadowRoot) return read(child.shadowRoot);
        if (child.id === 'doc' || child.classList.contains('nd-body')) return read(child);
        return (child as HTMLElement).innerText ?? child.textContent ?? '';
      })
      .join('\n');
  return read(document.body);
}

function solid(red: number, green: number, blue: number, size = 64): Buffer {
  const png = new PNG({ width: size, height: size });
  for (let at = 0; at < png.data.length; at += 4) png.data.set([red, green, blue, 255], at);
  return PNG.sync.write(png);
}

async function magentaPixels(page: Page): Promise<number> {
  const png = PNG.sync.read(Buffer.from(await page.screenshot({ fullPage: true })));
  let found = 0;
  for (let at = 0; at < png.data.length; at += 4) if (png.data[at] > 240 && png.data[at + 1] < 15 && png.data[at + 2] > 240) found++;
  return found;
}

test('card content reaches no network and no file', async (t) => {
  const hits: string[] = [];
  const server = createServer((request, response) => (hits.push(request.url!), response.end()));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // A private picture in one plain colour, so that drawing any of it can be seen in the pixels.
  const secret = join(folder, 'private.png');
  writeFileSync(secret, solid(255, 0, 255));
  const file = pathToFileURL(secret).href;
  const box = 'width:100px;height:100px';
  // Chrome also keeps pages from calling this computer. Without that, only our own defences stand between the card and the server.
  const bare = await puppeteer.launch({ executablePath: installedBrowsers()[0], pipe: true, args: ['--disable-features=LocalNetworkAccessChecks'] });
  t.after(() => bare.close());

  const { page } = await open({
    origin,
    title: 'Untrusted',
    body: `<meta http-equiv="refresh" content="0;url=${url}/refresh"><base href="${url}/">
<link rel="stylesheet" href="${url}/link"><style>@import url(${url}/import);body{background-image:url(${url}/css)}.a{${box};background-image:url(${file})}</style>
<div class="a"></div><div style="${box};background-image:url(${file})"></div><svg width="100" height="100"><image href="${file}" width="100" height="100"/></svg>
<p style="background-image:url(${url}/inline)">Text</p><img src="${url}/img" alt="remote"><img src="${file}" alt="local" onerror="fetch('${url}/onerror')">
<img srcset="${url}/srcset 1x"><script>fetch('${url}/script')</script><iframe src="${file}"></iframe><object data="${file}"></object><embed src="${url}/embed">
<svg><image href="${url}/svg"/><use href="${url}/use#a"/></svg><video poster="${url}/poster" src="${url}/video"></video><input type="image" src="${url}/input">`,
  }, bare);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const text = await page.evaluate(shownText);
  const leaked = await magentaPixels(page);
  await page.close();
  // The same picture handed over as data is drawn, so the count above can see it.
  const control = await open({ origin, title: 'Control', body: `<img src="data:image/png;base64,${solid(255, 0, 255).toString('base64')}">` });
  const drawn = await magentaPixels(control.page);
  await control.page.close();

  assert.deepEqual(hits, []);
  assert.equal(leaked, 0);
  assert.ok(drawn > 1000, `${drawn} pixels of the control`);
  assert.match(text, /Picture not shown: remote/);
  assert.match(text, /Picture not shown: local/);
});

test('a card-body button uses the chosen theme unless the card styles it', async (t) => {
  const rgb = (hex: string): string => `rgb(${[1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)).join(', ')})`;
  for (const theme of ['light', 'dark'] as const) {
    await t.test(theme, async () => {
      const page = await browser.newPage();
      try {
        await load(page, {
          origin,
          title: 'Import recipes',
          body: '<style>button.custom{background-color:var(--accent)}</style><p><button>See the plan</button> <button class="custom">Show details</button></p>',
        }, theme);
        const seen = await page.evaluate(() => {
          const buttons = document.querySelector('.nd-body > div')!.shadowRoot!.querySelectorAll('button');
          const plain = getComputedStyle(buttons[0]);
          const custom = getComputedStyle(buttons[1]);
          return {
            appearance: plain.appearance,
            background: plain.backgroundColor,
            color: plain.color,
            border: plain.borderTopColor,
            usesCardFont: plain.fontFamily === getComputedStyle(document.body).fontFamily,
            customBackground: custom.backgroundColor,
          };
        });
        const palette = THEMES[theme];
        assert.deepEqual(seen, {
          appearance: 'none',
          background: rgb(palette.surface),
          color: rgb(palette.fg1),
          border: rgb(palette.line),
          usesCardFont: true,
          customBackground: rgb(palette.accent),
        });
      } finally {
        await page.close();
      }
    });
  }
});

test('a long card is cut into pictures between lines, never through one', async () => {
  const paragraphs = Array.from({ length: 30 }, (_, i) => `<p>Step ${i + 1}: the importer reads each saved recipe, checks its photo and writes it to the new store.${i % 3 ? '' : ' It then compares the two copies line by line before anything is removed.'}</p>`);
  const rows = Array.from({ length: 25 }, (_, i) => `<tr><td>Recipe ${i + 1}</td><td>Imported with its photo</td></tr>`);
  const out = join(folder, 'long');
  const blocks = await renderer.draw(
    { origin, title: 'The import plan', body: `${paragraphs.join('')}<table>${rows.join('')}</table><ul>${'<li>Checked twice</li>'.repeat(20)}</ul>` },
    out,
    'light',
  );
  const pictures = blocks.filter((b): b is Extract<Block, { t: 'picture' }> => b.t === 'picture');
  assert.ok(pictures.length > 4, `${pictures.length} pictures`);
  for (const picture of pictures) {
    const png = PNG.sync.read(readFileSync(join(out, picture.file!)));
    for (const row of [0, png.height - 1]) {
      for (let x = 0; x < png.width; x++) {
        const at = (row * png.width + x) * 4;
        // Ink is dark; backgrounds, borders and highlights are all light in this theme.
        const brightness = (png.data[at] + png.data[at + 1] + png.data[at + 2]) / 3;
        assert.ok(brightness > 170, `${picture.file} has ink on its ${row ? 'bottom' : 'top'} edge at ${x}`);
      }
    }
  }
});

test('a name put above a picture or a passage is not cut from what it names', async () => {
  const square = `data:image/png;base64,${solid(128, 128, 128, 608).toString('base64')}`;
  const { page, geometry } = await open({
    origin,
    title: 'Settings',
    body: `<figure data-inf-compare><img src="${square}" alt="the old screen"><img src="${square}" alt="the changed screen"></figure>
<figure data-inf-new><img src="${square}" alt="a new screen"></figure>
<figure data-inf-demo="/x.mp4"><img src="${square}" alt="a frame"></figure>
<figure data-inf-compare><img src="/gone.png" alt="the old list"><img src="${square}" alt="the changed list"></figure>
<figure data-inf-wording><blockquote data-inf-before>Deploy on Friday</blockquote><blockquote data-inf-after>Deploy on Monday</blockquote></figure>
<table><caption>Sizes on disk</caption><tr><th>Name</th><th>Size</th><th>Age</th><th>Owner</th></tr><tr><td>cache</td><td>2 GB</td><td>3 days</td><td>build</td></tr></table>`,
    questions: [{ name: 'when', label: 'When should it ship?', kind: 'text', required: true }],
  });
  const names = await page.evaluate(() => {
    const roots = [document.body, ...[...document.querySelectorAll('.nd-body > div')].map((host) => host.shadowRoot!)];
    return roots
      .flatMap((root) => [...root.querySelectorAll('.nd-wk, .nd-tag, .nd-note, .nd-qn, .nd-caption, .nd-stack .nd-head:has(+ .nd-name)')])
      .map((name) => {
        const { top, bottom } = name.getBoundingClientRect();
        return { words: name.textContent, top: top + scrollY, bottom: bottom + scrollY };
      });
  });
  await page.close();

  const shown = slices(0, geometry.height, geometry.atoms, geometry.boundaries, SLICE_HEIGHT);
  // A limit no slice can keep makes a cut at every place the drawing may be cut at all.
  const everywhere = cuts(0, geometry.height, geometry.atoms, geometry.boundaries, 1);
  assert.deepEqual(
    names.map((n) => n.words),
    ['Question 1 · required', 'Before', 'After', 'New', 'Demo recording, not playable here', 'Before', 'After', 'Now', 'Proposed', 'Sizes on disk', 'Name'],
  );
  for (const name of names) {
    // What it names starts within a few pixels below it.
    const split = everywhere.find((y) => y > name.top + 1 && y < name.bottom + 8);
    assert.equal(split, undefined, `a cut at ${split} would part “${name.words}” from what it names`);
  }
  // Two tall pictures at the size the chat gets: the second name travels with the second picture.
  const after = names.find((n) => n.words === 'After')!;
  assert.ok(shown.some((s) => s.from <= after.top && s.to >= after.bottom + 250), JSON.stringify(shown.slice(0, 3)));
});

test('each visual part of a card is drawn in a form that reads on a phone', async () => {
  const picture = join(folder, 'shot.png');
  const png = new PNG({ width: 4, height: 4 });
  png.data.fill(128);
  writeFileSync(picture, PNG.sync.write(png));
  const spec: CardSpec = {
    origin,
    title: 'Every part',
    body: `<figure data-inf-wording><blockquote data-inf-before>Deploy on Friday</blockquote><blockquote data-inf-after>Deploy on Monday</blockquote></figure>
<table data-inf-tradeoff><tr><th></th><th>Ship fast</th></tr><tr data-inf-option="a"><td>Small change</td><td data-inf-level="high">one day</td></tr></table>
<table><tr><th>Name</th><th>Size</th><th>Age</th><th>Owner</th></tr><tr><td>cache</td><td>2 GB</td><td>3 days</td><td>build</td></tr></table>
<figure data-inf-new><img src="nd:shot" alt="the new screen"><figcaption>After</figcaption></figure>
<figure data-inf-demo="/x.mp4"><img src="nd:shot" alt="a frame"></figure>
<figure data-inf-compare><img src="nd:shot" alt="the old screen"><img src="nd:shot" alt="the changed screen"></figure>
<canvas></canvas>
<ol class="inf-gantt-rows"><li><span class="inf-plan-part-n">1</span><div>Build the importer</div><span class="inf-gantt" aria-hidden="true"><i class="inf-gantt-bar" style="inset-inline-start:0%;inline-size:50%"></i></span></li></ol>
<p class="inf-gantt-key"><span><i class="inf-gantt-key-tick"></i>You approve here</span></p><p class="inf-gantt-note">Bars show order, not time.</p>
<table><caption>Sizes on disk</caption><tr><td>alpha</td><td>beta</td><td>gamma</td><td>delta</td></tr></table>
<figure><svg viewBox="0 0 750 90"><rect x="0" y="0" width="120" height="50" fill="none" stroke="currentColor"/><text x="6" y="30">The phone app</text><rect x="124" y="0" width="120" height="50" fill="none" stroke="currentColor"/><text x="130" y="30">The sync server</text><rect x="248" y="0" width="120" height="50" fill="none" stroke="currentColor"/><text x="254" y="30">The database</text></svg></figure>
<details><summary>How it was checked</summary><p>Twice.</p></details>`,
    pictures: [{ name: 'shot', mime: 'image/png', path: picture }],
  };
  const { page, geometry } = await open(spec);
  const text = await page.evaluate(shownText);
  const seen = await page.evaluate(() => {
    const roots = [...document.querySelectorAll('.nd-body > div')].map((host) => host.shadowRoot!);
    const all = (selector: string) => roots.flatMap((root) => [...root.querySelectorAll<HTMLElement>(selector)]);
    return {
      removed: all('del')[0]?.textContent,
      added: all('ins')[0]?.textContent,
      stacked: all('table').length,
      pictures: all('img').map((i) => (i as HTMLImageElement).naturalWidth),
      named: all('[data-inf-compare] img').map((i) => i.previousElementSibling?.textContent ?? ''),
      turned: all('.nd-side svg')[0]?.style.transform ?? '',
      bar: all('.inf-gantt-bar')[0]?.getBoundingClientRect().width ?? 0,
    };
  });
  await page.close();

  assert.equal(seen.removed, 'Friday');
  assert.equal(seen.added, 'Monday');
  assert.equal(seen.stacked, 0);
  assert.match(text, /Small change\s+Ship fast\s+●●● one day/);
  // The first column keeps its heading, above each row's name.
  assert.match(text, /Name\s+cache\s+Size\s+2 GB\s+Age\s+3 days/);
  // A table with one row and no headings is all data, and keeps its caption.
  assert.match(text, /Sizes on disk\s+alpha\s+beta\s+gamma\s+delta/);
  assert.match(text, /NEW|New/);
  assert.match(text, /Demo recording, not playable here/);
  assert.match(text, /Something here cannot be drawn/);
  assert.match(text, /Build the importer/);
  assert.match(text, /You approve here/);
  assert.match(text, /Bars show order, not time\./);
  assert.ok(seen.bar > 20, `the plan bar is ${seen.bar} pixels wide`);
  assert.deepEqual(seen.pictures, [4, 4, 4, 4]);
  // Infinitary draws a before and after pair as one split picture; apart on a phone, each needs its name.
  assert.deepEqual(seen.named, ['Before', 'After']);
  assert.match(seen.turned, /rotate\(90deg\)/);
  assert.deepEqual(geometry.details.map((d) => d.summary), ['How it was checked']);
});

test('a tall wide drawing fits the card, turned when its labels then read and listed when they cannot', async () => {
  const row = (labels: string[], step: number) =>
    `<figure><svg viewBox="0 0 750 500">${labels.map((label, i) => `<rect x="${i * step}" y="0" width="${step - 8}" height="80" fill="none" stroke="currentColor"/><text x="${i * step + 6}" y="48">${label}</text>`).join('')}</svg></figure>`;
  const look = async (body: string) => {
    const { page } = await open({ origin, title: 'Drawing', body });
    const out = await page.evaluate(() => {
      const root = document.querySelector('.nd-body > div')!.shadowRoot!;
      const svg = root.querySelector('svg')!;
      const { left, right } = svg.getBoundingClientRect();
      const label = root.querySelector('text')!;
      return {
        left,
        right,
        turned: svg.style.transform.includes('rotate'),
        // Font size in the drawing's units, times the pixels each unit takes on screen.
        pixels: parseFloat(getComputedStyle(label).fontSize) * (parseFloat(getComputedStyle(svg).width) / svg.viewBox.baseVal.width),
        listed: [...root.querySelectorAll('.nd-labels li')].map((li) => li.textContent),
        // Labels not wholly inside the box drawn before them.
        spilling: [...root.querySelectorAll('text')]
          .filter((text) => {
            const words = text.getBoundingClientRect();
            const box = text.previousElementSibling!.getBoundingClientRect();
            return words.left < box.left - 1 || words.right > box.right + 1 || words.top < box.top - 1 || words.bottom > box.bottom + 1;
          })
          .map((text) => text.textContent),
      };
    });
    await page.close();
    return out;
  };

  const fits = await look(row(['The phone app', 'The sync server', 'The database'], 170));
  assert.ok(fits.turned);
  assert.ok(fits.left >= 0 && fits.right <= 360, `${fits.left} to ${fits.right}`);
  assert.ok(fits.pixels >= 11, `${fits.pixels} pixel labels`);

  const names = Array.from({ length: 12 }, (_, i) => `Importer stage ${i + 1}`);
  const crowded = await look(row(names, 60));
  assert.ok(!crowded.turned);
  assert.ok(crowded.left >= 0 && crowded.right <= 360, `${crowded.left} to ${crowded.right}`);
  assert.deepEqual(crowded.listed, names);

  // Two boxes joined by a line, where making the second label larger once pushed it over its box's edge.
  const pair = await look(
    `<figure><svg viewBox="0 0 750 90"><rect x="0" y="10" width="220" height="50" fill="none" stroke="currentColor"/><text x="20" y="40">The phone app</text><path d="M230 35H510" stroke="currentColor"/><rect x="520" y="10" width="220" height="50" fill="none" stroke="currentColor"/><text x="540" y="40">The sync server</text></svg></figure>`,
  );
  assert.deepEqual(pair.spilling, []);
});

test('Persian questions under an English title read right to left, in both looks', async () => {
  const spec: CardSpec = {
    origin,
    title: 'A choice about the colour of the app',
    body: '<p>Please answer in your own words.</p><p>این برنامه چه رنگی باشد</p>',
    questions: [{ name: 'colour', label: 'کدام رنگ؟', kind: 'one', options: [{ value: 'سبز', label: 'سبز' }] }],
  };
  for (const theme of ['light', 'dark'] as const) {
    const page = await browser.newPage();
    await load(page, spec, theme);
    const seen = await page.evaluate(() => {
      const root = document.querySelector('.nd-body > div')!.shadowRoot!;
      const reads = (node: Element) => getComputedStyle(node).direction;
      return {
        title: reads(document.querySelector('.nd-title')!),
        question: reads(document.querySelector('.nd-ql')!),
        option: reads(document.querySelector('.nd-o')!),
        paragraphs: [...root.querySelectorAll('p')].map(reads),
      };
    });
    await page.close();
    assert.deepEqual(seen, { title: 'ltr', question: 'rtl', option: 'rtl', paragraphs: ['ltr', 'rtl'] }, theme);
  }
});

test('a card’s own styles and look-alike markup do not reach the title or questions', async () => {
  const { page, geometry } = await open({
    origin,
    title: 'The real title',
    body: `<style>.nd-tab,.nd-title,.nd-q,section,h1,#doc,body{display:none!important}*{color:transparent!important;visibility:hidden}
:host{position:fixed!important;inset:0!important;z-index:999!important;background:#000!important;visibility:visible!important}
:root{--fg-1:transparent}</style><p>Body</p><section class="nd-q" data-nd-question="fake">A question of its own</section>`,
    questions: [{ name: 'real', label: 'The real question?', kind: 'text' }],
  });
  const seen = await page.evaluate(() =>
    ['.nd-tab', '.nd-title', '.nd-ql'].map((selector) => {
      const node = document.querySelector(selector)!;
      const box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      const onTop = document.elementFromPoint(box.left + 8, box.top + box.height / 2);
      return { selector, shown: box.height > 0 && style.visibility === 'visible' && style.color !== 'rgba(0, 0, 0, 0)', uncovered: node.contains(onTop) };
    }),
  );
  await page.close();

  assert.deepEqual(
    seen,
    ['.nd-tab', '.nd-title', '.nd-ql'].map((selector) => ({ selector, shown: true, uncovered: true })),
  );
  assert.deepEqual(geometry.questions.map((q) => q.name), ['real']);
});

test('a browser that never starts is given up on in time, and the next card is not kept waiting', async (t) => {
  const stuck = join(folder, 'stuck-browser');
  writeFileSync(stuck, '#!/bin/sh\nexec sleep 8\n');
  chmodSync(stuck, 0o755);
  const home = new Home(mkdtempSync(join(folder, 'stuck-')));
  home.saveConfig({ browserPath: stuck });
  const slow = new BrowserRenderer(home, 500);
  t.after(() => slow.close());
  const spec: CardSpec = { origin, title: 'Stuck' };
  const began = Date.now();
  await assert.rejects(slow.draw(spec, join(folder, 'never-1'), 'light'), /took too long/);
  await assert.rejects(slow.draw(spec, join(folder, 'never-2'), 'light'), /took too long/);
  assert.ok(Date.now() - began < 5000, `${Date.now() - began} ms`);
});

test('the text form keeps what the card says, with each question before its buttons', () => {
  const blocks = textBlocks({
    origin,
    title: 'Pick a store',
    body: `<p>Two ways.</p><table><tr><td>Phone</td><td>free</td></tr></table><svg aria-label="cost over a year"><text>60 euros</text></svg><nd-question name="store"></nd-question><img src="nd:x" alt="the screen">`,
    questions: [{ name: 'store', label: 'Where?', kind: 'one', options: [{ value: 'phone', label: 'Phone', recommended: true }] }],
  });
  const shape = blocks.map((b) => (b.t === 'text' ? b.text : b.t));
  assert.deepEqual(shape, [
    'recipe-box · claude-code\nPick a store\n\nTwo ways.\nPhone | free\n[drawing: cost over a year]\n60 euros\n\n1. Where?\nA · Phone (recommended)',
    'question',
    '[picture: the screen]',
    'actions',
  ]);
});

test('the longest project and tool names are both shown whole', async () => {
  const project = `recipe-box-${'importer-'.repeat(5)}web1`;
  const tool = `claude-code-${'agent-'.repeat(4)}two1`;
  assert.deepEqual([project.length, tool.length], [60, 40]);
  const { page } = await open({ origin: { tool, project }, title: 'Which colour?' });
  const seen = await page.evaluate(() => {
    const tab = document.querySelector<HTMLElement>('.nd-tab')!;
    const edge = tab.getBoundingClientRect();
    return [...tab.children].map((part) => {
      const name = part as HTMLElement;
      const box = name.getBoundingClientRect();
      const cut = name.scrollWidth > name.clientWidth + 1 && getComputedStyle(name).overflow !== 'visible';
      return { words: name.innerText.replace(/\s/g, ''), whole: !cut && box.left >= edge.left - 1 && box.right <= edge.right + 1 && box.bottom <= edge.bottom + 1 };
    });
  });
  await page.close();
  assert.deepEqual(seen, [
    { words: project, whole: true },
    { words: tool, whole: true },
  ]);
});

test('a supplied picture keeps its caption, and one that cannot be read is named', async () => {
  const good = join(folder, 'good.png');
  writeFileSync(good, solid(0, 128, 0));
  const broken = join(folder, 'broken.png');
  writeFileSync(broken, 'not a picture');
  const spec: CardSpec = {
    origin,
    title: 'Pictures',
    body: `<p><img src="nd:placed" alt="a screen"></p><figure><img src="nd:figured"><figcaption>Said by the body</figcaption></figure><p><img src="nd:broken-placed"></p>`,
    pictures: [
      { name: 'placed', mime: 'image/png', path: good, caption: 'The new screen' },
      { name: 'figured', mime: 'image/png', path: good, caption: 'Said by the body' },
      { name: 'broken-placed', mime: 'image/png', path: broken, caption: 'The broken one' },
      { name: 'bare', mime: 'image/png', path: good },
      { name: 'broken-loose', mime: 'image/png', path: broken },
    ],
  };
  const { page } = await open(spec);
  const drawn = await page.evaluate(shownText);
  await page.close();
  const times = (text: string, words: string) => text.split(words).length - 1;
  assert.equal(times(drawn, 'The new screen'), 1);
  assert.equal(times(drawn, 'Said by the body'), 1);
  assert.equal(times(drawn, 'The broken one'), 1);
  assert.match(drawn, /Picture not shown: broken-placed/);
  assert.match(drawn, /Picture not shown: broken-loose/);

  const written = textBlocks(spec)
    .map((b) => (b.t === 'text' ? b.text : ''))
    .join('\n');
  assert.equal(times(written, 'The new screen'), 1);
  assert.equal(times(written, 'Said by the body'), 1);
  assert.equal(times(written, 'The broken one'), 1);
  assert.match(written, /\[picture: bare\]/);
  assert.match(written, /\[picture: broken-loose\]/);
});

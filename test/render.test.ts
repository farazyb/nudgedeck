/* Drawing, with a real browser. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { PNG } from 'pngjs';
import type { Browser } from 'puppeteer-core';
import { Home } from '../src/core/config.ts';
import type { Block } from '../src/core/layout.ts';
import type { CardSpec } from '../src/core/model.ts';
import { installedBrowsers, launch } from '../src/core/render/browser.ts';
import { BrowserRenderer, load } from '../src/core/render/renderer.ts';
import { textBlocks } from '../src/core/render/text.ts';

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

async function open(spec: CardSpec) {
  const page = await browser.newPage();
  const geometry = await load(page, spec, 'light');
  return { page, geometry };
}

/* Intent: what a tool puts in a question is untrusted, so drawing it reaches no network and no file. */
test('card content reaches no network and no file', async (t) => {
  const hits: string[] = [];
  const server = createServer((request, response) => (hits.push(request.url!), response.end()));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const secret = join(folder, 'secret.txt');
  writeFileSync(secret, 'PRIVATE-FILE-CONTENT');
  const file = pathToFileURL(secret).href;

  const { page } = await open({
    origin,
    title: 'Untrusted',
    body: `<meta http-equiv="refresh" content="0;url=${url}/refresh"><base href="${url}/">
<link rel="stylesheet" href="${url}/link"><style>@import url(${url}/import);body{background-image:url(${url}/css)}p{background:url(${file})}</style>
<p style="background-image:url(${url}/inline)">Text</p><img src="${url}/img" alt="remote"><img src="${file}" alt="local" onerror="fetch('${url}/onerror')">
<img srcset="${url}/srcset 1x"><script>fetch('${url}/script')</script><iframe src="${file}"></iframe><object data="${file}"></object><embed src="${url}/embed">
<svg><image href="${url}/svg"/><use href="${url}/use#a"/></svg><video poster="${url}/poster" src="${url}/video"></video><input type="image" src="${url}/input">`,
  });
  await new Promise((resolve) => setTimeout(resolve, 500));
  const text = await page.evaluate(() => document.body.innerText);
  await page.close();

  assert.deepEqual(hits, []);
  assert.ok(!text.includes('PRIVATE-FILE-CONTENT'));
  assert.match(text, /Picture not shown: remote/);
  assert.match(text, /Picture not shown: local/);
});

/* Intent: a long question becomes several pictures, and no cut goes through a line of text. */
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

/* Intent: every visual part a question may hold is drawn, and one that cannot be drawn says so. */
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
<canvas></canvas>
<ol class="inf-gantt-rows"><li><span class="inf-plan-part-n">1</span><div>Build the importer</div><span class="inf-gantt"><span>bar</span></span></li></ol>
<figure><svg viewBox="0 0 750 90"><rect x="0" y="0" width="120" height="50" fill="none" stroke="currentColor"/><text x="6" y="30">The phone app</text><rect x="124" y="0" width="120" height="50" fill="none" stroke="currentColor"/><text x="130" y="30">The sync server</text><rect x="248" y="0" width="120" height="50" fill="none" stroke="currentColor"/><text x="254" y="30">The database</text></svg></figure>
<details><summary>How it was checked</summary><p>Twice.</p></details>`,
    pictures: [{ name: 'shot', mime: 'image/png', path: picture }],
  };
  const { page, geometry } = await open(spec);
  const seen = await page.evaluate(() => ({
    text: document.body.innerText,
    removed: document.querySelector('del')?.textContent,
    added: document.querySelector('ins')?.textContent,
    stacked: document.querySelectorAll('table').length,
    pictures: [...document.images].map((i) => i.naturalWidth),
    turned: document.querySelector('.nd-side svg')?.getAttribute('style') ?? '',
    bar: getComputedStyle(document.querySelector('.inf-gantt')!).display,
  }));
  await page.close();

  assert.equal(seen.removed, 'Friday');
  assert.equal(seen.added, 'Monday');
  assert.equal(seen.stacked, 0);
  assert.match(seen.text, /Small change\s+Ship fast\s+●●● one day/);
  assert.match(seen.text, /cache\s+Size\s+2 GB\s+Age\s+3 days/);
  assert.match(seen.text, /NEW|New/);
  assert.match(seen.text, /Demo recording, not playable here/);
  assert.match(seen.text, /Something here cannot be drawn/);
  assert.match(seen.text, /Build the importer/);
  assert.equal(seen.bar, 'none');
  assert.deepEqual(seen.pictures, [4, 4]);
  assert.match(seen.turned, /rotate\(90deg\)/);
  assert.deepEqual(geometry.details.map((d) => d.summary), ['How it was checked']);
});

/* Intent: the plain text form, used when drawing fails, keeps everything the question says. */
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

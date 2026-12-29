/* The look of a drawn card: the "Index" design, light and dark. */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/** Card width in CSS pixels; a phone's width, so text is drawn at its reading size. */
export const WIDTH = 360;
/** Three device pixels per CSS pixel keeps text sharp on a phone. */
export const SCALE = 3;

interface Tokens {
  page: string;
  surface: string;
  raised: string;
  fg1: string;
  fg2: string;
  fg3: string;
  line: string;
  accent: string;
  onAccent: string;
  highlight: string;
  idle: string;
  ok: string;
  warn: string;
  danger: string;
  okDim: string;
  warnDim: string;
  dangerDim: string;
}

export const THEMES: Record<'light' | 'dark', Tokens> = {
  light: {
    page: '#DCE6E1', surface: '#EFF4F1', raised: '#FFFFFF', fg1: '#10261F', fg2: '#36493F', fg3: '#64766D', line: '#CBD8D1',
    accent: '#0E6B4F', onAccent: '#FFFFFF', highlight: '#FFE48A', idle: '#A5B5AD', ok: '#0E6B4F', warn: '#9A5B00', danger: '#B3322C',
    okDim: '#DCF0E6', warnDim: '#FBEBCB', dangerDim: '#F8E0DE',
  },
  dark: {
    page: '#0C1814', surface: '#1D2E27', raised: '#152420', fg1: '#EDF5F0', fg2: '#BFD0C7', fg3: '#8BA096', line: '#2C4037',
    accent: '#58C99B', onAccent: '#062016', highlight: '#5A4A12', idle: '#54695F', ok: '#58C99B', warn: '#EDB457', danger: '#FF8A80',
    okDim: '#1C3D30', warnDim: '#40321A', dangerDim: '#47231F',
  },
};

const resolve = createRequire(import.meta.url).resolve;

const FACES: [family: string, pack: string, file: string, range: string][] = [
  ['ND Display', 'schibsted-grotesk', 'schibsted-grotesk-latin-wght-normal', 'U+0000-00FF,U+0131,U+0152-0153,U+02C6,U+02DA,U+02DC,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212'],
  ['ND Display', 'schibsted-grotesk', 'schibsted-grotesk-latin-ext-wght-normal', 'U+0100-02AF,U+1E00-1EFF,U+20A0-20AB'],
  ['ND Body', 'hanken-grotesk', 'hanken-grotesk-latin-wght-normal', 'U+0000-00FF,U+0131,U+0152-0153,U+02C6,U+02DA,U+02DC,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212'],
  ['ND Body', 'hanken-grotesk', 'hanken-grotesk-latin-ext-wght-normal', 'U+0100-02AF,U+1E00-1EFF,U+20A0-20AB'],
  ['ND Persian', 'vazirmatn', 'vazirmatn-arabic-wght-normal', 'U+0600-06FF,U+0750-077F,U+200C-200E,U+FB50-FDFF,U+FE70-FEFF'],
];

let faces: string | undefined;

/** The fonts travel inside the page, which may not fetch anything. */
function fontFaces(): string {
  faces ??= FACES.map(([family, pack, file, range]) => {
    const folder = dirname(resolve(`@fontsource-variable/${pack}/package.json`));
    const data = readFileSync(join(folder, 'files', `${file}.woff2`)).toString('base64');
    return `@font-face{font-family:'${family}';src:url(data:font/woff2;base64,${data}) format('woff2');font-weight:100 900;unicode-range:${range}}`;
  }).join('');
  return faces;
}

export function stylesheet(theme: 'light' | 'dark'): string {
  const t = THEMES[theme];
  // The names Infinitary's card markup uses, so its pictures keep their colors.
  const tokens = `:root{color-scheme:${theme};
--page:${t.page};--fg-1:${t.fg1};--fg-2:${t.fg2};--fg-3:${t.fg3};--bg-0:${t.page};--bg-1:${t.surface};--bg-2:${t.surface};--bg-3:${t.raised};
--line-1:${t.line};--line-2:${t.line};--idle:${t.idle};--accent:${t.accent};--on-accent:${t.onAccent};--accent-dim:${t.highlight};
--ok:${t.ok};--warn:${t.warn};--danger:${t.danger};--ok-dim:${t.okDim};--warn-dim:${t.warnDim};--danger-dim:${t.dangerDim};
--captain:${t.accent};--raised:${t.raised};--surface:${t.surface};
--font-mono:ui-monospace,'SF Mono',Menlo,'DejaVu Sans Mono',monospace;--font-sans:'ND Body','ND Persian',system-ui,sans-serif;
--space-1:4px;--space-2:8px;--space-3:12px;--space-4:16px;--space-5:24px;--space-6:32px;
--radius-sm:6px;--radius-md:10px;--radius-lg:14px;--radius-1:6px;--radius-2:10px;--radius-3:14px;
--text-xs:12px;--text-sm:14px;--text-base:16px;--text-md:16px;--text-lg:19px;--text-xl:22px;--dur-fast:0s;--dur-med:0s;--dur-slow:0s}`;
  return fontFaces() + tokens + CSS;
}

/*
 * The page and every part of the body get these. A card's own <style> follows in the body's parts,
 * so the few rules that must win there are written more specifically.
 */
export const CSS = `
*{box-sizing:border-box;animation:none!important;transition:none!important}
html,body{margin:0}
body{width:${WIDTH}px;background:var(--page);color:var(--fg-2);font:400 16px/1.5 var(--font-sans);padding:14px 10px 12px;-webkit-font-smoothing:antialiased;overflow-wrap:anywhere}
.nd-tab{display:inline-flex;flex-wrap:wrap;column-gap:8px;align-items:center;min-height:36px;padding:10px 16px 6px;background:var(--raised);border-radius:12px 12px 0 0;font:650 14px/1.2 var(--font-sans);color:var(--fg-3);max-width:100%;overflow-wrap:anywhere}
.nd-tab b{color:var(--accent)}
.nd-tab>*{min-width:0}
#doc{background:var(--raised);border-radius:0 14px 14px 14px;padding:14px 18px 18px}
[dir=rtl] .nd-tab{border-radius:12px 12px 0 0}
[dir=rtl] #doc{border-radius:14px 0 14px 14px}
:host>:last-child,#doc>:last-child{margin-bottom:0}
.nd-body{display:flow-root;contain:paint;padding-inline:3px;margin-inline:-3px}
p,ul,ol,figure,table,dl,pre,blockquote{margin:0 0 14px}
figure{margin-inline:0}
a{color:inherit;text-decoration-color:var(--idle)}
button{appearance:none;max-inline-size:100%;overflow-wrap:anywhere;font:600 14px/1.35 var(--font-sans);color:var(--fg-1);background:var(--surface);border:1px solid var(--line-1);border-radius:var(--radius-sm);padding:4px 10px}
b,strong{color:var(--fg-1);font-weight:650}
h1,h2,h3,h4,h5{font-family:'ND Display','ND Persian',system-ui,sans-serif;color:var(--fg-1);text-wrap:balance}
#doc>h1.nd-title{font-size:28px;line-height:1.13;font-weight:750;letter-spacing:-.022em;margin:0 0 16px}
[dir=rtl] h1.nd-title,h1.nd-title[dir=rtl]{letter-spacing:0}
h1{font-size:22px;line-height:1.2}
h2,h3,h4,h5{font-size:20px;line-height:1.2;font-weight:720;letter-spacing:-.012em;margin:24px 0 10px}
h4,h5{font-size:17px}
.nd-lead{background:linear-gradient(transparent 8%,var(--accent-dim) 8%,var(--accent-dim) 94%,transparent 94%);-webkit-box-decoration-break:clone;box-decoration-break:clone;padding:1px 3px;margin-inline:-3px}
figcaption{font-size:14px;line-height:1.45;color:var(--fg-3);margin-top:8px}
ul,ol{padding-inline-start:20px}
li{margin-bottom:6px}
hr{border:0;border-top:1px solid var(--line-1);margin:18px 0}
img,video{display:block;max-width:100%;height:auto;border-radius:8px}
svg{max-width:100%;height:auto;overflow:visible;fill:currentColor;font-family:var(--font-sans)}
svg :is(path,polyline,line):not([fill]){fill:none}
:host figure>svg{display:block;width:100%}
table{width:100%;border-collapse:collapse;font-size:14.5px;line-height:1.4}
th{text-align:start;font-weight:600;font-size:13px;color:var(--fg-3);padding:0 8px 6px 0}
td{padding:8px 8px 8px 0;border-top:1px solid var(--line-1);vertical-align:top}
pre,code,kbd,.inf-mono{font-family:var(--font-mono);font-size:.9em}
pre{background:var(--surface);border-radius:8px;padding:10px 12px;white-space:pre-wrap;overflow-wrap:anywhere;direction:ltr;text-align:left}
kbd{border:1px solid var(--line-1);border-radius:5px;padding:0 5px}
blockquote{margin-inline:0;padding-inline-start:12px;border-inline-start:3px solid var(--line-1)}
mark{background:var(--accent-dim);color:var(--fg-1)}
.inf-muted{color:var(--fg-3)}
.inf-row{display:flex;gap:8px;flex-wrap:wrap}
.inf-grid{display:grid;gap:8px}
.inf-panel,[data-inf-copy]{background:var(--surface);border-radius:10px;padding:12px 14px}
[data-inf-copy]{white-space:pre-wrap;font-family:var(--font-mono);font-size:14px}
.nd-tag{display:inline-block;font:700 11px/1.6 var(--font-sans);letter-spacing:.06em;text-transform:uppercase;color:var(--on-accent);background:var(--accent);border-radius:5px;padding:0 6px;margin-bottom:6px}
.nd-note{font-size:13.5px;color:var(--fg-3)}
.nd-missing{display:block;border:1.5px dashed var(--idle);border-radius:8px;padding:8px 10px;font-size:13.5px;color:var(--fg-3);margin:0 0 14px}
.nd-q{margin:22px 0 4px}
.nd-q .nd-ql{font:700 19px/1.25 'ND Display','ND Persian',system-ui,sans-serif;color:var(--fg-1);margin:0 0 12px;text-wrap:balance}
.nd-q .nd-qn{display:block;font:600 13px/1.4 var(--font-sans);color:var(--accent);margin-bottom:4px}
.nd-o{display:grid;grid-template-columns:34px 1fr;gap:12px;border:1.5px solid var(--line-1);border-radius:10px;padding:12px;margin-bottom:8px;font-size:15px;line-height:1.42}
.nd-o .nd-k{width:34px;height:34px;display:grid;place-items:center;font:750 16px/1 'ND Display',system-ui,sans-serif;border-radius:50%;background:var(--surface);color:var(--fg-1)}
.nd-o b{display:block}
.nd-o .nd-d{display:block;color:var(--fg-3);font-size:14px;margin-top:2px}
.nd-o .nd-t{display:block;margin-top:5px;font:650 12.5px/1.3 var(--font-sans);color:var(--accent)}
.nd-o.nd-rec{border-color:var(--accent)}
.nd-o.nd-rec .nd-k{background:var(--accent);color:var(--on-accent)}
.nd-o.nd-danger .nd-t.nd-asks{color:var(--danger)}
.nd-qfoot{font-size:13.5px;color:var(--fg-3);margin:2px 0 8px}
del{color:var(--danger);background:var(--danger-dim);text-decoration:line-through}
ins{color:var(--fg-1);background:var(--ok-dim);text-decoration:none}
.nd-wk{display:block;font:700 12px/1.4 var(--font-sans);color:var(--fg-3);text-transform:uppercase;letter-spacing:.05em;margin-bottom:4px}
img+.nd-wk,img+img{margin-top:10px}
.nd-stack{margin:0 0 14px}
.nd-stack>div{border:1px solid var(--line-1);border-radius:10px;padding:10px 12px;margin-bottom:8px;font-size:14.5px;line-height:1.4}
.nd-stack .nd-name{display:block;font-weight:700;color:var(--fg-1);margin-bottom:4px}
.nd-stack .nd-cell{display:grid;grid-template-columns:minmax(0,40%) 1fr;gap:8px;padding:3px 0}
.nd-stack .nd-head{color:var(--fg-3);font-size:13px}
.nd-level{letter-spacing:2px;color:var(--accent);white-space:nowrap}
.nd-stack .nd-cell.nd-bare{grid-template-columns:1fr}
.nd-caption{margin:0 0 8px;font-size:14px;color:var(--fg-3)}
.nd-labels{margin-top:8px;font-size:14px}
ol.inf-gantt-rows,.inf-plan-parts ol{list-style:none;margin:0 0 8px;padding:0}
.inf-plan-parts li{display:grid;grid-template-columns:auto minmax(0,1fr);column-gap:8px;margin:0}
.inf-plan-parts li+li{margin-top:8px}
ol.inf-gantt-rows{display:grid;grid-template-columns:auto minmax(0,1fr) minmax(0,0.8fr);column-gap:8px;padding-top:22px}
ol.inf-gantt-rows>li{--inf-gantt-y:calc(4px + .75em);grid-column:1/-1;display:grid;grid-template-columns:subgrid;align-items:start;margin:0;padding:4px 0;line-height:1.5}
ol.inf-gantt-rows>li+li{margin:0;border-top:1px solid var(--line-1)}
.inf-plan-part-n{font-family:var(--font-mono);font-size:12px;color:var(--fg-3);min-width:2ch;text-align:end}
ol.inf-gantt-rows .inf-plan-part-n{line-height:24px}
[data-inf-plan-step]>.inf-plan-part-n{color:var(--captain);text-transform:uppercase}
ol.inf-gantt-rows>li>div>strong{display:block}
.inf-plan-parts-k{font-size:12px;color:var(--fg-3);letter-spacing:.05em;text-transform:uppercase;margin-bottom:4px}
.inf-gantt{position:relative;align-self:stretch;margin-block:-4px;margin-inline-end:4px;border-inline-start:1px solid var(--accent)}
.inf-gantt>i{position:absolute;display:block}
.inf-gantt-axis{position:absolute;inset-inline-start:0;bottom:100%;margin-bottom:2px;font-size:12px;line-height:1.3;color:var(--accent);white-space:nowrap}
.inf-gantt-bar{top:calc(var(--inf-gantt-y) - 5px);height:10px;border:1px solid var(--idle);border-radius:4px;background:var(--bg-3)}
.inf-gantt-step{border-color:var(--captain);background:var(--ok-dim)}
.inf-gantt-if{border-style:dashed}
.inf-gantt-tick{top:calc(var(--inf-gantt-y) - 8px);height:16px;width:2px;margin-inline-start:-1px;background:var(--fg-2)}
.inf-gantt-mark{top:calc(var(--inf-gantt-y) - 5px);width:10px;height:10px;margin-inline-start:-5px;background:var(--fg-2);transform:rotate(45deg)}
.inf-gantt-v{width:0;top:0;bottom:0;border-inline-start:1px dashed var(--fg-3)}
.inf-gantt-from{top:calc(var(--inf-gantt-y) + 5px)}
.inf-gantt-to{bottom:auto;height:var(--inf-gantt-y)}
.inf-gantt-h{top:var(--inf-gantt-y);height:0;border-top:1px dashed var(--fg-3)}
.inf-gantt-note{margin:8px 0;font-size:12px;color:var(--fg-3)}
.inf-gantt-key{display:flex;flex-wrap:wrap;gap:4px 12px;margin:8px 0;font-size:12px;color:var(--fg-3)}
.inf-gantt-key>span{display:inline-flex;align-items:center;gap:4px}
.inf-gantt-key i{display:inline-block}
.inf-gantt-key-wait{width:14px;height:0;border-top:1px dashed var(--fg-3)}
.inf-gantt-key-tick{width:2px;height:12px;background:var(--fg-2)}
.inf-gantt-key-if{width:18px;height:10px;border:1px dashed var(--idle);border-radius:4px;background:var(--bg-3)}
.inf-gantt-key-outside{width:8px;height:8px;margin-inline:1px;background:var(--fg-2);transform:rotate(45deg)}
details{margin:0 0 14px}
summary{display:none}
.nd-side{position:relative;width:100%;margin:8px 0 14px}
`;

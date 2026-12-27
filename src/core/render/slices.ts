/* Where a tall drawing is cut into pictures. Never through a line of text. */

/** A range nothing may be cut through: a line of text, an image, a table row. */
export type Atom = [top: number, bottom: number];

export interface Boundary {
  y: number;
  /** Higher is a better place to cut; below zero only when nothing else fits, such as right under a heading. */
  rank: number;
}

const inside = (y: number, atoms: Atom[]): boolean => atoms.some(([top, bottom]) => y > top + 0.5 && y < bottom - 0.5);

/** Cut positions, in whole pixels, for the range from `top` to `bottom`, each slice at most `max` tall where possible. */
export function cuts(top: number, bottom: number, atoms: Atom[], boundaries: Boundary[], max: number): number[] {
  const rank = (y: number): number => {
    const near = boundaries.filter((b) => Math.abs(b.y - y) <= 4).map((b) => b.rank);
    if (!near.length) return 0;
    const low = Math.min(...near);
    return low < 0 ? low : Math.max(...near);
  };
  const candidates = [...new Set([...atoms.map(([, b]) => Math.ceil(b)), ...atoms.map(([t]) => Math.floor(t)), ...boundaries.map((b) => Math.round(b.y))])]
    .filter((y) => y > top && y < bottom && !inside(y, atoms))
    .sort((a, b) => a - b);
  const out: number[] = [];
  let from = top;
  while (bottom - from > max) {
    const fits = candidates.filter((y) => y > from && y <= from + max);
    // A short slice looks broken, so the better places are looked for in the lower half.
    let next: number | undefined;
    for (const y of fits.filter((y) => y > from + max / 2)) if (next === undefined || rank(y) >= rank(next)) next = y;
    // With nothing there, something tall follows: as much as possible goes before it.
    next ??= fits.filter((y) => rank(y) >= 0).at(-1) ?? fits.at(-1);
    // Something taller than a whole slice stays whole.
    next ??= candidates.find((y) => y > from + max);
    if (next === undefined) break;
    out.push(next);
    from = next;
  }
  return out;
}

export interface Span {
  from: number;
  to: number;
}

/** The slices of a range, leaving out any that would show nothing. */
export function slices(top: number, bottom: number, atoms: Atom[], boundaries: Boundary[], max: number): Span[] {
  if (bottom - top < 1) return [];
  const points = [top, ...cuts(top, bottom, atoms, boundaries, max), bottom];
  const spans = points.slice(1).map((to, i) => ({ from: points[i], to }));
  const shows = (s: Span): boolean => atoms.some(([a, b]) => b > s.from + 0.5 && a < s.to - 0.5);
  const out: Span[] = [];
  for (const span of spans) {
    if (shows(span)) out.push(span);
    // Empty space at the end belongs to the slice above, so the card's lower edge is kept.
    else if (out.length && out[out.length - 1].to === span.from) out[out.length - 1].to = span.to;
  }
  return out;
}

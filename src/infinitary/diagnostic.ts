import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig } from '../core/config.ts';
import { defaultHome } from '../core/paths.ts';
import { BrowserRenderer } from '../core/render/renderer.ts';
import { findCommand, ownerCommand, Refused } from './axi.ts';
import { frontCards, presentation, type AppCard } from './cards.ts';
import { verifiedFile } from './files.ts';

export interface Diagnostic {
  format: 1;
  launch: 'found' | 'missing';
  command: 'reachable' | 'app-closed' | 'switched-off' | 'crew-refused' | 'unavailable' | 'skipped';
  frontCards: number | null;
  drawing: 'passed' | 'failed' | 'no-front-card' | 'skipped';
  file: 'verified' | 'failed' | 'no-card-file' | 'skipped';
}

export async function diagnose(folder: string, command: string | undefined, configDir = defaultHome()): Promise<Diagnostic> {
  const report: Diagnostic = { format: 1, launch: command ? 'found' : 'missing', command: 'skipped', frontCards: null, drawing: 'skipped', file: 'skipped' };
  if (!command) return report;
  const read = ownerCommand(command, folder);
  let cards: AppCard[];
  try {
    cards = await frontCards(read);
    report.command = 'reachable';
    report.frontCards = cards.length;
  } catch (error) {
    const message = error instanceof Refused ? error.message : '';
    report.command = /never for the crew/.test(message) ? 'crew-refused' : /is off in Settings/.test(message) ? 'switched-off'
      : /not open|could not reach Infinitary/.test(message) ? 'app-closed' : 'unavailable';
    return report;
  }
  const candidate = cards.find((card) => card.files?.length) ?? cards[0];
  if (!candidate) return { ...report, drawing: 'no-front-card', file: 'no-card-file' };
  let drawer: BrowserRenderer | undefined;
  try {
    const config = readConfig(configDir);
    drawer = new BrowserRenderer({ config: () => config });
    const spec = await presentation(read, candidate, folder);
    const blocks = await drawer.draw(spec, join(folder, 'drawing'), config.theme);
    report.drawing = blocks.some((block) => block.t === 'picture') ? 'passed' : 'failed';
  } catch { report.drawing = 'failed'; }
  finally { await drawer?.close(); }
  const file = candidate.files?.[0];
  if (!file) return { ...report, file: 'no-card-file' };
  try {
    await verifiedFile(read, candidate.id, file, folder);
    report.file = 'verified';
  } catch { report.file = 'failed'; }
  return report;
}

export async function checkInfinitary(): Promise<number> {
  const folder = await mkdtemp(join(tmpdir(), 'nudgedeck-check-'));
  try {
    const report = await diagnose(folder, findCommand());
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.command === 'reachable' && report.drawing === 'passed' && report.file === 'verified' ? 0 : 1;
  } finally { await rm(folder, { recursive: true, force: true }); }
}

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { Home } from '../core/config.ts';
import { generation, owner } from '../core/owner.ts';
import { readIfPresent, writePrivate } from '../core/paths.ts';
import { Store } from '../core/store.ts';
import { findCommand, ownerCommand, Refused } from './axi.ts';

const setting = (home: Home) => join(home.dir, 'infinitary.json');

function bridgeSettings(home: Home): { ownerSession: number; command: string } | undefined {
  try {
    const raw = readIfPresent(setting(home));
    const value = raw && JSON.parse(raw);
    if (value?.enabled === true && typeof value.command === 'string' && isAbsolute(value.command) && Number.isSafeInteger(value.ownerSession)) {
      return { ownerSession: value.ownerSession, command: value.command };
    }
  } catch { /* An unreadable optional integration does not prevent the core from starting. */ }
  return undefined;
}

export async function configuredBridge(home: Home) {
  const settings = bridgeSettings(home);
  if (!settings) return undefined;
  const { infinitaryExtension } = await import('./bridge.ts');
  return infinitaryExtension(settings);
}

interface SetupPrompt {
  say(text: string): void;
  yes(text: string, initial: boolean): Promise<boolean>;
}

export async function offerInfinitary(prompt: SetupPrompt, home: Home): Promise<void> {
  const command = findCommand();
  if (!command) return;
  const earlier = bridgeSettings(home);
  const store = new Store(home.database);
  try {
    const shown = store.tx(() => ({ owner: owner(store), session: generation(store) }));
    if (!shown.owner) return;
    const current = () => generation(store) === shown.session;
    const changed = () => prompt.say('The Telegram owner changed. Run setup again to connect Infinitary.');
    prompt.say('Infinitary command is installed. It gives programs you start outside Infinitary the same authority as your window.');
    prompt.say('If connected, your front cards, replies and files pass through Telegram, which is not end-to-end encrypted.');
    const enabled = await prompt.yes(`Connect your Infinitary cards and first mate to ${shown.owner.name}, this Telegram owner?`, earlier?.ownerSession === shown.session);
    if (!current()) return changed();
    if (!enabled) {
      const saved = store.tx(() => {
        if (!current()) return false;
        writePrivate(setting(home), JSON.stringify({ enabled: false }));
        return true;
      });
      if (!saved) return changed();
      if (earlier) prompt.say('Restart NudgeDeck to disconnect the bridge.');
      return;
    }
    const folder = await mkdtemp(join(tmpdir(), 'nudgedeck-setup-'));
    try {
      const { frontCards } = await import('./cards.ts');
      await frontCards(ownerCommand(command, folder, undefined, { current, atomic: (work) => store.tx(work) }));
      prompt.say('Infinitary command is on.');
    } catch (error) {
      if (!current()) return changed();
      prompt.say(error instanceof Refused ? error.message : 'NudgeDeck could not read Infinitary’s card list.');
      prompt.say('Open Infinitary and turn on Infinitary command in Settings → Integrations.');
    } finally { await rm(folder, { recursive: true, force: true }); }
    const saved = store.tx(() => {
      if (!current()) return false;
      writePrivate(setting(home), JSON.stringify({ enabled: true, command, ownerSession: shown.session }));
      return true;
    });
    if (!saved) return changed();
    prompt.say('Start or restart NudgeDeck from your own terminal, not from an Infinitary task.');
  } finally { store.close(); }
}

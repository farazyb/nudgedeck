import { accessSync, constants, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { botId, checkToken, replaceToken, type Bot } from '../core/account.ts';
import { AlreadyRunning, type Home } from '../core/config.ts';
import { Core } from '../core/core.ts';
import { CODE_MINUTES, owner, pairingState, startPairing } from '../core/owner.ts';
import { writePrivate } from '../core/paths.ts';
import { errorText } from '../core/redact.ts';
import { downloadBrowser, installedBrowsers } from '../core/render/browser.ts';
import { BrowserRenderer } from '../core/render/renderer.ts';
import { Store } from '../core/store.ts';
import { Telegram, TelegramError } from '../core/telegram.ts';
import { botApi } from './local-api.ts';
import { installLocalSpeech, localSpeech, supported } from '../voice/local.ts';
import type { Prompt } from './prompt.ts';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const BOTFATHER = `Your agents reach you through a Telegram bot that only you own.

  1. In Telegram, open a chat with @BotFather.
  2. Send /newbot, then give it a name and a username ending in "bot".
  3. BotFather replies with a token. Paste it here; it is not shown as you type.

Use a bot made for NudgeDeck alone: only one program can listen to a bot.`;

export const PRIVACY = `Before you go on: chats with Telegram bots are not end-to-end encrypted.
Telegram's servers can read what your agents ask and what you answer.
Do not send secrets through this bot.`;

/** Asks for a token until Telegram accepts one whose bot sends nothing to a web address. */
export async function askToken(prompt: Prompt, home: Home): Promise<{ token: string; bot: Bot }> {
  if (home.usesLocalApi()) throw new Error('Move the current bot back to the cloud before replacing its token.');
  const apiBase = home.config().apiBase;
  for (;;) {
    const token = await prompt.secret('Bot token:');
    if (!/^\d+:[\w-]+$/.test(token)) {
      prompt.say('That does not look like a token. It is digits, a colon, then letters and digits.');
      continue;
    }
    try {
      const bot = await checkToken(token, apiBase);
      const telegram = new Telegram(token, apiBase);
      const hook = await telegram.call<{ url?: string }>('getWebhookInfo');
      if (hook.url) {
        prompt.say('This bot sends its messages to a web address, so another program uses it. Make a new bot for NudgeDeck.');
        continue;
      }
      prompt.say(`That is @${bot.username}.`);
      return { token, bot };
    } catch (error) {
      prompt.say(error instanceof TelegramError && error.code === 401 ? 'Telegram refused that token.' : errorText(error));
    }
  }
}

/**
 * Listens to the bot from this process, unless the running service already does. Only one may:
 * the lock says which, where a status call that merely timed out would not.
 */
async function listenIfAlone(home: Home): Promise<{ store: Store; stop(): Promise<void> } | undefined> {
  let release: () => void;
  try {
    release = home.lock();
  } catch (error) {
    if (error instanceof AlreadyRunning) return undefined;
    throw error;
  }
  let api: Awaited<ReturnType<typeof botApi>> | undefined;
  let core: Core | undefined;
  try {
    api = await botApi(home, (message) => process.stderr.write(`${message}\n`));
    const running = new Core({ home, connect: api.connect, renderer: new BrowserRenderer(home), pollSeconds: 5, pairingOnly: true });
    core = running;
    await running.start();
    const activeApi = api;
    return {
      store: running.ctx.store,
      async stop() {
        try { await running.stop(); } finally { await activeApi.stop(); release(); }
      },
    };
  } catch (error) {
    try { await core?.stop(); } finally { await api?.stop(); release(); }
    throw error;
  }
}

/** Shows a one-time code and waits until its sender becomes the owner. */
export async function pair(prompt: Prompt, home: Home, bot: Bot): Promise<boolean> {
  const store = new Store(home.database);
  let own: Awaited<ReturnType<typeof listenIfAlone>>;
  try {
    for (;;) {
      // Asked for each code, in case the service stopped while the last one waited.
      own ??= await listenIfAlone(home);
      const { code } = startPairing(store, Date.now());
      prompt.say();
      prompt.say(bot.username
        ? `Now prove the bot is yours. Send this code to @${bot.username}, or open the link on your phone:`
        : 'Now prove the bot is yours. Send this code to your NudgeDeck bot in Telegram:');
      prompt.say();
      prompt.say(`    ${code}`);
      if (bot.username) prompt.say(`    https://t.me/${bot.username}?start=${code}`);
      prompt.say();
      prompt.say(`It works once, for ${CODE_MINUTES} minutes. Waiting…`);
      let state = pairingState(store, Date.now()).state;
      while (state === 'waiting') {
        await sleep(500);
        state = pairingState(store, Date.now()).state;
      }
      if (state === 'paired') break;
      prompt.say(state === 'expired' ? 'The code ran out.' : 'Too many wrong codes were sent.');
      if (!(await prompt.yes('Show a new code?', true))) return false;
    }
    // Lets the welcome message leave before this command stops listening.
    for (let i = 0; own && i < 20 && own.store.get("SELECT 1 FROM jobs WHERE status<>'failed' AND json_extract(payload,'$.pairing')=1"); i++) await sleep(250);
    prompt.say(`Done. ${bot.username ? `@${bot.username}` : 'Your bot'} now answers only ${owner(store)!.name}.`);
    return true;
  } finally {
    await own?.stop();
    store.close();
  }
}

/** Draws a small card, which only works when the browser and its sandbox do. */
export async function canDraw(home: Home): Promise<string | undefined> {
  const renderer = new BrowserRenderer(home);
  const folder = mkdtempSync(join(tmpdir(), 'nudgedeck-'));
  try {
    await renderer.draw({ origin: { tool: 'NudgeDeck' }, title: 'Test', body: '<p>Test</p>' }, folder, 'light');
    return undefined;
  } catch (error) {
    return errorText(error);
  } finally {
    await renderer.close();
    rmSync(folder, { recursive: true, force: true });
  }
}

export async function chooseBrowser(prompt: Prompt, home: Home): Promise<void> {
  for (const browserPath of installedBrowsers()) {
    home.saveConfig({ browserPath });
    if (!(await canDraw(home))) {
      prompt.say(`Cards are drawn with ${browserPath}.`);
      return;
    }
  }
  home.saveConfig({ browserPath: undefined });
  prompt.say('No installed browser can draw cards.');
  if (await prompt.yes('Download a small Chromium for this (about 150 MB)?', true)) {
    try {
      home.saveConfig({ browserPath: await downloadBrowser(home.browsers) });
      const problem = await canDraw(home);
      if (!problem) return prompt.say('Cards are drawn with the downloaded browser.');
      prompt.say(`The downloaded browser could not start safely: ${problem.split('\n')[0]}`);
      if (/sandbox/i.test(problem)) prompt.say('This system blocks its sandbox. Installing Chrome or Chromium from your system usually fixes that.');
    } catch (error) {
      prompt.say(`The download failed: ${errorText(error)}`);
    }
    home.saveConfig({ browserPath: undefined });
  }
  prompt.say('Cards will arrive as plain text, with the same buttons.');
}

export async function chooseSpeech(prompt: Prompt, home: Home): Promise<void> {
  if (!supported()) return;
  prompt.say('Voice messages pass through Telegram. NudgeDeck can turn English speech into text on this computer without sending it to a speech provider. Other languages are not transcribed.');
  prompt.say('The transcript is shown in this chat and passed to the same destination as typed text. The original recording is kept.');
  if (home.config().voice === 'local') {
    if (!(await prompt.yes('Keep English voice transcription on?', true))) home.saveConfig({ voice: undefined });
    return;
  }
  if (!(await prompt.yes('Download the local speech engine and model (about 2 GB) and turn on English transcription?', false))) return;
  try {
    prompt.say('Downloading local speech. This can take several minutes.');
    await installLocalSpeech(home);
    home.saveConfig({ voice: 'local' });
    prompt.say('English voice transcription is on.');
  } catch {
    prompt.say('Local speech could not be installed. Voice transcription is off. Run "nudgedeck setup" to try again.');
  }
}

export function connectHelp(home: Home): string {
  return `Connect your AI tools to NudgeDeck. The name after "mcp" is what the chat shows, and a tool
reads only the questions asked under its own name.

  Claude Code without the plugin: claude mcp add --scope user nudgedeck -- nudgedeck mcp claude-code
  Codex:        codex mcp add nudgedeck -- nudgedeck mcp codex
  Cursor and others, in their MCP settings:
    { "mcpServers": { "nudgedeck": { "command": "nudgedeck", "args": ["mcp", "cursor"] } } }

A tool that connects by address instead of a command: run "nudgedeck connect <name>".
The running service listens on port ${home.config().port}.`;
}

/**
 * For a tool that connects by address. Its key goes to a private file, not the screen. While the
 * service is stopped, another program could take the port and be sent this key; the command cannot be fooled so.
 */
export function connectByAddress(home: Home, name: string): string {
  const key = home.toolKey(name);
  const folder = join(home.dir, 'tool-keys');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, name);
  writePrivate(file, `${key}\n`);
  return `${name} connects to http://127.0.0.1:${home.config().port}/mcp with the header
"Authorization: Bearer <key>", where <key> is the line in ${file}.`;
}

/** Saves the token, then proves the owner when this bot does not already know them. */
export async function connectBot(prompt: Prompt, home: Home, token: string, bot: Bot): Promise<boolean> {
  const store = new Store(home.database);
  const { keptOwner } = replaceToken(home, store, token);
  store.close();
  if (keptOwner) {
    prompt.say('Same bot, so you remain its owner.');
    return true;
  }
  return pair(prompt, home, bot);
}

export async function currentBot(home: Home): Promise<Bot | undefined> {
  const token = home.token();
  if (!token) return undefined;
  if (home.usesLocalApi()) return { id: Number(botId(token)), username: '' };
  try {
    return await checkToken(token, home.config().apiBase);
  } catch (error) {
    if (error instanceof TelegramError && error.code === 401) return undefined;
    // Telegram being unreachable does not make the saved token wrong.
    return { id: Number(botId(token)), username: '' };
  }
}

function findLocalApiBinary(): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    try {
      const path = realpathSync(join(dir, 'telegram-bot-api'));
      accessSync(path, constants.X_OK);
      return path;
    } catch { /* not installed in this directory */ }
  }
  return undefined;
}

/** Change the requested endpoint only while polling is stopped. The next start performs the move. */
export async function chooseLocalApi(prompt: Prompt, home: Home): Promise<void> {
  const before = home.config().localApi === true;
  prompt.say('Telegram’s optional local Bot API sends files up to 2,000 MB and removes the cloud download limit.');
  const enabled = await prompt.yes('Use Telegram’s local Bot API server?', before);
  if (!enabled && !before) return;
  let unlock: (() => void) | undefined;
  try {
    unlock = home.lock();
  } catch (error) {
    if (!(error instanceof AlreadyRunning)) throw error;
    prompt.say('Stop NudgeDeck before changing the Bot API. You can run "nudgedeck local-api" after stopping it.');
    return;
  }
  try {
    if (enabled && !home.localCredentials()) {
      prompt.say('Install Telegram’s telegram-bot-api executable on your PATH. Get your api_id and api_hash from API development tools at https://my.telegram.org. They are separate from your bot token and are not shown as you type.');
      home.saveLocalCredentials(await prompt.secret('Telegram api_id:'), await prompt.secret('Telegram api_hash:'));
    }
    const binary = enabled && !home.config().localApiBinary ? findLocalApiBinary() : undefined;
    home.saveConfig({ localApi: enabled, ...(binary ? { localApiBinary: binary } : {}) });
    prompt.say(enabled
      ? 'On the next start, NudgeDeck will start the local server and move your bot to it.'
      : 'On the next start, NudgeDeck will log the bot out of the local server before using the cloud again. Keep the executable and credentials until the move completes.');
  } finally {
    unlock();
  }
}

/* Setup and the owner's commands: the bot token, the one-time code, the look, the browser and tools. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { botId, checkToken, replaceToken, type Bot } from '../core/account.ts';
import type { Home } from '../core/config.ts';
import { Core } from '../core/core.ts';
import { CODE_MINUTES, owner, pairingState, startPairing } from '../core/owner.ts';
import { errorText } from '../core/redact.ts';
import { downloadBrowser, installedBrowsers } from '../core/render/browser.ts';
import { BrowserRenderer } from '../core/render/renderer.ts';
import { Store } from '../core/store.ts';
import { Telegram, TelegramError } from '../core/telegram.ts';
import type { Prompt } from './prompt.ts';
import { serviceStatus } from './service.ts';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const BOTFATHER = `Your agents reach you through a Telegram bot that only you own.

  1. In Telegram, open a chat with @BotFather.
  2. Send /newbot, then give it a name and a username ending in "bot".
  3. BotFather replies with a token. Paste it here; it is not shown as you type.

Use a bot made for NudgeDeck alone: only one program can listen to a bot.`;

export const PRIVACY = `Before you go on: chats with Telegram bots are not end-to-end encrypted.
Telegram's servers can read what your agents ask and what you answer.
Do not send secrets through this bot.`;

/** Asks for a token until Telegram accepts one that nothing else is using. */
export async function askToken(prompt: Prompt, home: Home): Promise<{ token: string; bot: Bot }> {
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

/** Shows a one-time code and waits until its sender becomes the owner. */
export async function pair(prompt: Prompt, home: Home, bot: Bot): Promise<boolean> {
  const running = await serviceStatus(home);
  // The running service listens to the bot; without it, this command listens for the code itself.
  const own = running ? undefined : new Core({ home, renderer: new BrowserRenderer(home), pollSeconds: 5 });
  const store = own ? own.ctx.store : new Store(home.database);
  try {
    await own?.start();
    for (;;) {
      const { code } = startPairing(store, Date.now());
      prompt.say();
      prompt.say(`Now prove the bot is yours. Send this code to @${bot.username}, or open the link on your phone:`);
      prompt.say();
      prompt.say(`    ${code}`);
      prompt.say(`    https://t.me/${bot.username}?start=${code}`);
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
    for (let i = 0; own && i < 20 && store.get("SELECT 1 FROM jobs WHERE status<>'failed' AND kind='text'"); i++) await sleep(250);
    prompt.say(`Done. @${bot.username} now answers only ${owner(store)!.name}.`);
    return true;
  } finally {
    if (own) await own.stop();
    else store.close();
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

export function connectHelp(home: Home): string {
  const { port } = home.config();
  return `Connect your AI tools to NudgeDeck:

  Claude Code:  claude mcp add --scope user nudgedeck -- nudgedeck mcp
  Codex:        codex mcp add nudgedeck -- nudgedeck mcp
  Cursor and others, in their MCP settings:
    { "mcpServers": { "nudgedeck": { "command": "nudgedeck", "args": ["mcp"] } } }

Tools that connect by address use http://127.0.0.1:${port}/mcp with the header
"Authorization: Bearer <key>", where <key> is "install" in ${join(home.dir, 'keys.json')}.`;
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
  try {
    return await checkToken(token, home.config().apiBase);
  } catch (error) {
    if (error instanceof TelegramError && error.code === 401) return undefined;
    // Telegram being unreachable does not make the saved token wrong.
    return { id: Number(botId(token)), username: '' };
  }
}

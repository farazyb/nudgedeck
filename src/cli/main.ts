#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { join } from 'node:path';
import { disconnect } from '../core/account.ts';
import { Home } from '../core/config.ts';
import { markSetup, owner, setupUnfinished } from '../core/owner.ts';
import { defaultHome } from '../core/paths.ts';
import { errorText } from '../core/redact.ts';
import { Store } from '../core/store.ts';
import { runNativeHook, setCodexMode } from '../hooks/client.ts';
import { findTool, installClaude, installCodex } from '../hooks/setup.ts';
import { offerInfinitary } from '../infinitary/setup.ts';
import { runStdio } from '../mcp/stdio.ts';
import { autostarts, removeAutostart } from './autostart.ts';
import { afterUpdate, launchAtLogin, runs, takesOver, uninstall, update, WHY_NOT_STARTED } from './install.ts';
import { Prompt, Stopped } from './prompt.ts';
import { serviceStatus, startService, VERSION } from './service.ts';
import { askToken, BOTFATHER, chooseBrowser, chooseLocalApi, connectBot, connectByAddress, connectHelp, currentBot, pair, PRIVACY } from './setup.ts';

const HELP = `NudgeDeck ${VERSION}: your AI tools' questions on your phone, through your own Telegram bot.

  nudgedeck setup          set up your bot, the look and your tools
  nudgedeck start          run the service
  nudgedeck mcp <name>     the MCP server your tool starts (stdio), under that name
  nudgedeck away | here    choose where Codex asks for approvals
  nudgedeck status         what is set up and running
  nudgedeck connect [name] how to connect your tools; with a name, by address
  nudgedeck theme <light|dark>
  nudgedeck autostart <on|off>
  nudgedeck local-api      choose the optional local Telegram server
  nudgedeck replace-token  use a new bot token
  nudgedeck move-owner     move the bot to another Telegram account
  nudgedeck disconnect     forget the bot and its owner
  nudgedeck update         install the newest version
  nudgedeck uninstall      remove NudgeDeck and everything it saved
  nudgedeck --version`;

const UNFINISHED = 'NudgeDeck is not fully set up. Run "nudgedeck setup" to finish it.';

/** Setup's questions, in order. Returns whether to start at login, or nothing when the owner was not proved. */
async function questions(prompt: Prompt, home: Home): Promise<boolean | undefined> {
  prompt.say(`NudgeDeck ${VERSION}\n`);
  const bot = await currentBot(home);
  const store = new Store(home.database);
  const known = owner(store);
  store.close();
  if (bot && known && (await prompt.yes(`Keep the bot ${bot.username ? `@${bot.username} ` : ''}owned by ${known.name}?`, true))) {
    prompt.say();
  } else {
    prompt.say(PRIVACY);
    prompt.say();
    prompt.say(BOTFATHER);
    prompt.say();
    const next = await askToken(prompt, home);
    // Before the token is saved, so that from here on whoever asks knows. A new token for the same bot undoes nothing.
    if (!known || next.bot.id !== bot?.id) marking(home, true);
    if (!(await connectBot(prompt, home, next.token, next.bot))) return undefined;
  }
  prompt.say();
  const theme = (await prompt.ask(`Draw cards light or dark? [${home.config().theme}]`)).toLowerCase();
  if (theme === 'light' || theme === 'dark') home.saveConfig({ theme });
  await chooseBrowser(prompt, home);
  await chooseLocalApi(prompt, home);
  prompt.say();
  const claude = findTool('claude-code');
  if (claude && await prompt.yes('Install the NudgeDeck plugin for Claude Code?', false)) {
    try {
      installClaude(home, join(home.dir, 'claude-launch'), claude);
      prompt.say('NudgeDeck is installed for Claude Code. Start a new Claude Code session to use it.');
    } catch (error) { prompt.say(errorText(error).split('\n')[0]); }
  }
  if (findTool('codex') && await prompt.yes('Install the NudgeDeck approval hook for Codex?', false)) {
    try {
      installCodex(home);
      prompt.say('In Codex, open /hooks and review and trust the NudgeDeck hook. Approvals stay on the computer until you choose away.');
    } catch (error) { prompt.say(errorText(error).split('\n')[0]); }
  }
  prompt.say(connectHelp(home));
  prompt.say();
  await offerInfinitary(prompt, home);
  const atLogin = await prompt.yes('Start NudgeDeck automatically when you log in?', true);
  marking(home, false);
  return atLogin;
}

function marking(home: Home, unfinished: boolean): void {
  const store = new Store(home.database);
  try { markSetup(store, unfinished); } finally { store.close(); }
}

/** Ends this command with what setup left undone, however it ended. */
function endedEarly(prompt: Prompt, home: Home, error?: unknown): never {
  const store = new Store(home.database);
  const unfinished = setupUnfinished(home, store);
  store.close();
  // The question it stopped at is still on the line.
  prompt.say();
  if (error && !(error instanceof Stopped)) process.stderr.write(`${errorText(error)}\n`);
  // Going through a finished setup again and stopping does not take it apart.
  prompt.say(unfinished ? UNFINISHED : 'Setup stopped before its last question. Run "nudgedeck setup" to go through it again.');
  // Not only an exit code: a browser download may still be going on.
  process.exit(1);
}

const OLDER = 'An older NudgeDeck still runs without the new settings. Stop it: press Ctrl+C where "nudgedeck start" runs.';

async function setup(prompt: Prompt, home: Home): Promise<void> {
  const stop = (): void => (prompt.stopped ? process.exit(1) : prompt.stop());
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let atLogin: boolean | undefined;
  try {
    atLogin = await Promise.race([
      questions(prompt, home),
      // A moment to stop listening to the bot; a long download is not waited for.
      new Promise<never>((_, reject) => (prompt.onStop = () => setTimeout(() => reject(new Stopped()), 3000))),
    ]);
  } catch (error) {
    endedEarly(prompt, home, error);
  }
  if (atLogin === undefined) endedEarly(prompt, home);
  prompt.onStop = undefined;

  const since = Date.now();
  if (atLogin) {
    try {
      launchAtLogin(home);
      const now = await takesOver(home, since, () => prompt.say(`${OLDER}\nWaiting for it to stop…`), () => prompt.stopped);
      if (now === 'new') return prompt.say('NudgeDeck is running and starts at login.');
      process.exitCode = 1;
      return prompt.say(now === 'older'
        ? 'The older NudgeDeck still runs, so the new settings are not in use. Once you stop it, the new one starts by itself.'
        : `NudgeDeck is set to start at login, but is not running. ${WHY_NOT_STARTED}`);
    } catch (error) {
      prompt.say(`That did not work: ${errorText(error).split('\n')[0]}`);
    }
  } else if (autostarts(home.dir)) {
    removeAutostart();
    prompt.say('NudgeDeck no longer starts at login.');
    // macOS answers before the service has stopped.
    for (let i = 0; i < 20 && (await serviceStatus(home)); i++) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  prompt.say((await runs(home, since)) === 'older' ? `${OLDER} Then run "nudgedeck start" again.` : 'Run "nudgedeck start" when you want questions on your phone.');
}

async function main(args: string[]): Promise<void> {
  const [command, argument] = args;
  if (!command || command === 'help' || command === '--help') return void process.stdout.write(`${HELP}\n`);
  if (command === '--version') return void process.stdout.write(`${VERSION}\n`);
  if (command === 'hook') {
    try {
      if (argument === 'claude-code' || argument === 'codex') await runNativeHook(new Home(defaultHome()), argument);
    } catch { /* Hooks give no decision if the local service home cannot be used. */ }
    return;
  }
  if (command === 'check-infinitary') {
    const { checkInfinitary } = await import('../infinitary/diagnostic.ts');
    process.exitCode = await checkInfinitary();
    return;
  }
  const home = new Home(defaultHome());
  if (command === 'away' || command === 'here') return void process.stdout.write(`${await setCodexMode(home, command)}\n`);

  if (command === 'mcp') {
    if (!argument) throw new Error('Say which tool this is, for example "nudgedeck mcp claude-code".');
    return runStdio(VERSION, home.socket, argument, home.toolKey(argument));
  }
  if (command === 'start') {
    const service = await startService(home);
    process.stderr.write(`NudgeDeck ${VERSION} is running on 127.0.0.1:${service.port}.\n`);
    if (setupUnfinished(home, service.core.ctx.store)) process.stderr.write(`${UNFINISHED}\n`);
    const stop = (): void => void service.close().then(() => process.exit(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    return;
  }
  if (command === 'connect') return void process.stdout.write(`${argument ? connectByAddress(home, argument) : connectHelp(home)}\n`);
  if (command === 'theme') {
    if (argument !== 'light' && argument !== 'dark') throw new Error('Say "nudgedeck theme light" or "nudgedeck theme dark".');
    home.saveConfig({ theme: argument });
    return void process.stdout.write(`New cards are drawn ${argument}.\n`);
  }
  if (command === 'autostart') {
    if (argument === 'on') launchAtLogin(home);
    else if (argument === 'off') removeAutostart();
    else throw new Error('Say "nudgedeck autostart on" or "nudgedeck autostart off".');
    return void process.stdout.write(`NudgeDeck ${argument === 'on' ? 'starts' : 'no longer starts'} at login.\n`);
  }
  const say = (text: string): void => void process.stdout.write(`${text}\n`);
  if (command === 'update') return await update(VERSION, say);
  // Run by "update" with the new version's files.
  if (command === 'after-update') return afterUpdate(home, VERSION, say);

  const prompt = new Prompt();
  try {
    if (command === 'local-api') return await chooseLocalApi(prompt, home);
    if (command === 'setup') return await setup(prompt, home);
    if (command === 'uninstall') return await uninstall(prompt, home);
    if (command === 'status') {
      const running = await serviceStatus(home);
      const bot = await currentBot(home);
      const store = new Store(home.database);
      const known = owner(store);
      store.close();
      prompt.say(`Service: ${running ? `running (version ${running.version})` : 'not running'}`);
      prompt.say(`Bot: ${bot ? (bot.username ? `@${bot.username}` : home.usesLocalApi() ? '(assigned to local Bot API)' : '(Telegram unreachable)') : 'none set up'}`);
      prompt.say(`Owner: ${known?.name ?? 'none'}`);
      prompt.say(`Cards: ${home.config().theme}`);
      return;
    }
    if (command === 'replace-token') {
      const next = await askToken(prompt, home);
      await connectBot(prompt, home, next.token, next.bot);
      return;
    }
    if (command === 'move-owner') {
      const bot = await currentBot(home);
      if (!bot) throw new Error('No bot is set up. Run "nudgedeck setup".');
      prompt.say('The current owner keeps the bot until the new account sends the code.');
      await pair(prompt, home, bot);
      return;
    }
    if (command === 'disconnect') {
      if (home.usesLocalApi()) throw new Error('Move the bot back to Telegram’s cloud before disconnecting.');
      if (!(await prompt.yes('Forget the bot and its owner? Open questions can no longer be answered.', false))) return;
      const store = new Store(home.database);
      await disconnect(home, store);
      store.close();
      prompt.say('Disconnected. The token is deleted from this computer. Delete the bot in @BotFather if you no longer want it.');
      return;
    }
    throw new Error(`There is no "${command}" command.\n\n${HELP}`);
  } finally {
    prompt.close();
  }
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`${errorText(error)}\n`);
  process.exitCode = 1;
});

/*
 * Release intent: someone installs NudgeDeck from nothing on a clean Linux or macOS computer,
 * connects a bot, gets an agent's text and files, finds the service again after a restart,
 * updates it and removes it completely.
 *
 * Run against an installed `nudgedeck`, on a computer that is thrown away afterwards. The one
 * difference from the README: config.json points at a local stand-in instead of Telegram.
 *
 *   NUDGEDECK_JOURNEY=1 node --experimental-strip-types test/journey/install.ts <phase>
 *
 * Phases: fresh, restarted, update <newer tarball>, remove.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { FakeTelegram, OWNER, TOKEN } from '../fake-telegram.ts';
import { standInModel } from './stand-in-model.ts';

assert.equal(process.env.NUDGEDECK_JOURNEY, '1', 'This installs and removes NudgeDeck. Run it only on a computer you will throw away.');

const mac = process.platform === 'darwin';
const dir = mac ? join(homedir(), 'Library', 'Application Support', 'nudgedeck') : join(homedir(), '.config', 'nudgedeck');
const entry = mac ? join(homedir(), 'Library', 'LaunchAgents', 'dev.nudgedeck.plist') : join(homedir(), '.config', 'systemd', 'user', 'nudgedeck.service');
const codexHooks = join(homedir(), '.codex', 'hooks.json');
const project = join(homedir(), 'journey-project');
const TELEGRAM_PORT = 8765;

const run = (command: string, args: string[]): string => execFileSync(command, args, { encoding: 'utf8' });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const step = (text: string): void => void process.stdout.write(`✓ ${text}\n`);

/** The running service's process number, or nothing while it does not answer. */
function servicePid(): Promise<number | undefined> {
  return new Promise((resolve) => {
    const sent = request({ socketPath: join(dir, 'service.sock'), path: '/status', signal: AbortSignal.timeout(1000) }, (response) => {
      let text = '';
      response.on('data', (chunk) => (text += chunk));
      response.on('end', () => resolve((JSON.parse(text) as { pid: number }).pid));
    });
    sent.on('error', () => resolve(undefined));
    sent.end();
  });
}

async function running(other?: number): Promise<number> {
  for (const end = Date.now() + 60_000; Date.now() < end; await sleep(250)) {
    const pid = await servicePid();
    if (pid && pid !== other) return pid;
  }
  throw new Error('The service did not come up.');
}

/** Runs one nudgedeck command, typing each answer when its question appears. */
async function converse(args: string[], answers: [RegExp, (match: RegExpExecArray) => void | string][]): Promise<string> {
  const child = spawn('nudgedeck', args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let screen = '';
  child.stdout.on('data', (chunk) => (screen += chunk));
  child.stderr.on('data', (chunk) => (screen += chunk));
  let exit: number | null | undefined;
  child.on('close', (code) => (exit = code));
  let seen = 0;
  const waiting = [...answers];
  for (const end = Date.now() + 240_000; exit === undefined; await sleep(50)) {
    assert.ok(Date.now() < end, `"nudgedeck ${args[0]}" stopped at:\n${screen}`);
    for (let i = 0; i < waiting.length; i++) {
      const match = waiting[i][0].exec(screen.slice(seen));
      if (!match) continue;
      seen += match.index + match[0].length;
      const answer = waiting[i][1](match);
      if (typeof answer === 'string') child.stdin.write(`${answer}\n`);
      waiting.splice(i, 1);
      break;
    }
  }
  process.stdout.write(screen);
  assert.equal(exit, 0, screen);
  return screen;
}

/** An agent's text and a file, sent the way Claude Code sends them: through the installed MCP command. */
async function agentSends(fake: FakeTelegram, words: string): Promise<Client> {
  mkdirSync(project, { recursive: true });
  const bytes = randomBytes(300_000);
  writeFileSync(join(project, 'build.apk'), bytes);
  const client = new Client({ name: 'claude-code', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: 'nudgedeck', args: ['mcp', 'claude-code'], cwd: project }));
  await client.callTool({ name: 'tell', arguments: { project: 'journey', message: words } }, { timeout: 60_000 });
  await client.callTool({ name: 'send_file', arguments: { project: 'journey', paths: ['build.apk'] } }, { timeout: 60_000 });
  await fake.until(() => fake.texts().some((text) => text.includes(words)), 'the text');
  await fake.until(() => fake.sent('sendDocument').length, 'the file');
  const file = fake.sent('sendDocument')[0].files.document;
  assert.equal(file.name, 'build.apk');
  assert.ok(file.bytes.equals(bytes), 'the file arrived changed');
  step('an agent’s text and file reached the chat, the file unchanged under its own name');
  return client;
}

const pluginList = (): string => run('claude', ['plugin', 'list']);

/** The real Claude Code, with the plugin setup installed and no account, sends a text and a file. */
async function claudeCodeSends(fake: FakeTelegram): Promise<void> {
  const words = 'Hello from Claude Code';
  const bytes = randomBytes(50_000);
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'report.pdf'), bytes);
  const model = await standInModel([
    { tool: '__tell', input: { project: 'journey', message: words } },
    { tool: '__send_file', input: { project: 'journey', paths: ['report.pdf'] } },
  ]);
  const child = spawn('claude', ['-p', 'Send me a hello and report.pdf', '--allowedTools', 'mcp__plugin_nudgedeck_nudgedeck__tell,mcp__plugin_nudgedeck_nudgedeck__send_file'], {
    cwd: project,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ANTHROPIC_BASE_URL: model.url, ANTHROPIC_AUTH_TOKEN: 'stand-in', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ENABLE_TOOL_SEARCH: 'false' },
    timeout: 120_000,
  });
  let screen = '';
  child.stdout.on('data', (chunk) => (screen += chunk));
  child.stderr.on('data', (chunk) => (screen += chunk));
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  model.server.closeAllConnections();
  model.server.close();
  assert.equal(code, 0, screen);
  await fake.until(() => fake.texts().some((text) => text.includes(words)), 'the text from Claude Code', 60_000);
  await fake.until(() => fake.sent('sendDocument').some((call) => call.files.document.name === 'report.pdf' && call.files.document.bytes.equals(bytes)), 'the file from Claude Code', 60_000);
  step('Claude Code, through the installed plugin, sent a text and a file to the chat');
}

async function fresh(fake: FakeTelegram): Promise<void> {
  assert.ok(!existsSync(dir), `${dir} is already there; this is not a clean computer.`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ apiBase: fake.url }), { mode: 0o600 });

  const screen = await converse(['setup'], [
    [/Bot token:/, () => TOKEN],
    [/\n {4}([A-Z0-9]{4}-[A-Z0-9]{4})\n[\s\S]*Waiting…/, (match) => void fake.send(OWNER, { text: `/start ${match[1]}` })],
    [/light or dark\?[^\n]*/, () => ''],
    [/Download a small Chromium[^?]*\? \[Y\/n\]/, () => 'y'],
    [/local Bot API server\? \[y\/N\]/, () => ''],
    [/Install the NudgeDeck plugin for Claude Code\? \[y\/N\]/, () => 'y'],
    [/Install the NudgeDeck approval hook for Codex\? \[y\/N\]/, () => 'y'],
    [/when you log in\? \[Y\/n\]/, () => 'y'],
  ]);
  assert.match(screen, /@sams_nudge_bot now answers only Sam\./);
  // A computer with no browser downloads one, with nothing else installed to unpack it.
  assert.doesNotMatch(screen, /The download failed/);
  assert.match(screen, /NudgeDeck is installed for Claude Code\./);
  assert.match(screen, /In Codex, open \/hooks/);
  assert.match(screen, /NudgeDeck is running and starts at login\./);
  assert.match(pluginList(), /nudgedeck@nudgedeck-local[\s\S]*enabled/);
  assert.match(readFileSync(codexHooks, 'utf8'), / hook codex"/);
  assert.match(run('nudgedeck', ['status']), /Service: running[\s\S]*Owner: Sam/);
  step('setup paired the owner, connected Claude Code and Codex, and left the service running');

  await claudeCodeSends(fake);
  fake.calls.length = 0;
  fake.chat.clear();

  const client = await agentSends(fake, 'Hello from a clean install');
  const asked = await client.callTool({ name: 'ask', arguments: { project: 'journey', title: 'Ship it?', options: ['Yes', 'No'], wait_seconds: 0 } }, { timeout: 60_000 });
  const { question_id } = JSON.parse((asked.content as { text: string }[])[0].text) as { question_id: number };
  // Text cards number their buttons, drawn ones do not.
  for (const label of [/A · Yes$/, /^Review and send$/, /^Send$/]) {
    await fake.until(() => fake.buttons().some((button) => label.test(button.text)), `the ${label} button`, 60_000);
    fake.tap(label);
  }
  const answer = await client.callTool({ name: 'collect', arguments: { question_id, wait_seconds: 30 } }, { timeout: 60_000 });
  assert.match((answer.content as { text: string }[])[0].text, /Yes/);
  step('the first question was answered and collected');
  await client.close();

  const pid = await running();
  process.kill(pid, 'SIGKILL');
  await running(pid);
  step('the service came back after being killed');
}

/** After the computer restarted, or the user logged out and in. */
async function restarted(fake: FakeTelegram): Promise<void> {
  await running();
  step('the service is running again without being started by hand');
  await (await agentSends(fake, 'Hello after the restart')).close();
}

/**
 * "update" with a newer release on a stand-in for the project's GitHub releases. The command itself
 * goes to GitHub, so the installed update is called with its requests sent to the stand-in.
 */
async function update(tarball: string): Promise<void> {
  const name = basename(tarball);
  const next = name.match(/^nudgedeck-(\d+\.\d+\.\d+)\.tgz$/)![1];
  const releases = createServer((asked, response) => {
    if (asked.url === '/latest') return void response.writeHead(302, { location: `/releases/tag/v${next}` }).end();
    if (asked.url === `/download/v${next}/SHA256SUMS`) return void response.end(`${createHash('sha256').update(readFileSync(tarball)).digest('hex')}  ${name}\n`);
    if (asked.url === `/download/v${next}/${name}`) return void response.end(readFileSync(tarball));
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => releases.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(releases.address() as { port: number }).port}`;
  const installed = join(run('npm', ['root', '-g']).trim(), 'nudgedeck', 'dist', 'cli', 'install.js');
  const script = `const { update } = await import(${JSON.stringify(installed)});
    await update(process.argv[1], console.log, undefined, undefined, (url, options) => fetch(url.replace('https://github.com/farazyb/nudgedeck/releases', process.argv[2]), options));`;
  const before = await running();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script, run('nudgedeck', ['--version']).trim(), base], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 240_000 });
  let screen = '';
  child.stdout.on('data', (chunk) => (screen += chunk));
  child.stderr.on('data', (chunk) => (screen += chunk));
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  releases.closeAllConnections();
  releases.close();
  process.stdout.write(screen);
  assert.equal(code, 0, screen);
  assert.match(screen, new RegExp(`NudgeDeck ${next} is running\\.`));
  assert.doesNotMatch(screen, /ExperimentalWarning/);
  assert.equal(run('nudgedeck', ['--version']).trim(), next);
  await running(before);
  assert.match(pluginList(), new RegExp(`nudgedeck@nudgedeck-local[\\s\\S]*${next}`));
  step(`update installed ${next}, restarted the service and updated the Claude Code plugin`);
}

async function remove(): Promise<void> {
  const command = run('which', ['nudgedeck']).trim();
  const screen = await converse(['uninstall'], [[/Remove it all\? \[y\/N\]/, () => 'y']]);
  assert.match(screen, /NudgeDeck is removed\./);
  assert.ok(!existsSync(dir), `${dir} is still there`);
  assert.ok(!existsSync(entry), `${entry} is still there`);
  assert.ok(!existsSync(command), `${command} is still there`);
  assert.doesNotMatch(pluginList(), /nudgedeck/);
  assert.doesNotMatch(readFileSync(codexHooks, 'utf8'), /nudgedeck/i);
  assert.equal(await servicePid(), undefined);
  step('uninstall left no command, service, settings, plugin or hook');
}

const [phase, argument] = process.argv.slice(2);
if (phase === 'update') await update(argument);
else if (phase === 'remove') await remove();
else {
  const fake = await FakeTelegram.start(TELEGRAM_PORT);
  try {
    if (phase === 'fresh') await fresh(fake);
    else if (phase === 'restarted') await restarted(fake);
    else throw new Error('Say fresh, restarted, update <tarball> or remove.');
  } finally {
    await fake.stop();
  }
}

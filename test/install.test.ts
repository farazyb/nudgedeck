/*
 * First-release intent: an update command, a complete uninstall, and start-up at login only when
 * chosen. The journey in test/journey runs the installed package; these cover what it cannot.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { loadAgent, startsHome, unitText } from '../src/cli/autostart.ts';
import { installedPrefix, newer, update } from '../src/cli/install.ts';
import { Home } from '../src/core/config.ts';
import { installCodex } from '../src/hooks/setup.ts';

/** A scratch account: no tool on PATH but Node, and no start-up entry. */
function account(t: { after(run: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'nudgedeck-uninstall-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const codex = join(root, 'codex');
  const home = new Home(join(root, 'nudgedeck'));
  const env = { HOME: root, PATH: dirname(process.execPath), NUDGEDECK_HOME: home.dir, CODEX_HOME: codex };
  const uninstall = (answer: string): string => execFileSync(process.execPath, ['--experimental-strip-types', 'src/cli/main.ts', 'uninstall'], { env, input: answer, encoding: 'utf8' });
  mkdirSync(codex);
  writeFileSync(join(codex, 'hooks.json'), JSON.stringify({ hooks: { PermissionRequest: [{ hooks: [{ type: 'command', command: 'their-own-hook' }] }] } }));
  installCodex(home, codex);
  home.saveToken('7204315566:AAHfakeFakeFakeFakeFakeFakeFake_0x1');
  home.toolKey('cursor');
  writeFileSync(join(home.received, 'photo.jpg'), 'sent from the phone');
  return { home, uninstall, hooks: () => readFileSync(join(codex, 'hooks.json'), 'utf8') };
}

test('uninstall removes what NudgeDeck made and leaves other hooks and files', (t) => {
  const { home, uninstall, hooks } = account(t);
  writeFileSync(join(home.dir, 'notes.txt'), 'put here by the person');

  const screen = uninstall('y\n');

  assert.equal(existsSync(join(home.dir, 'token')), false);
  assert.equal(existsSync(join(home.dir, 'keys.json')), false);
  assert.equal(existsSync(join(home.dir, 'received')), false);
  assert.equal(readFileSync(join(home.dir, 'notes.txt'), 'utf8'), 'put here by the person');
  assert.match(screen, /files NudgeDeck did not make[^\n]*notes\.txt/);
  assert.deepEqual(JSON.parse(hooks()).hooks.PermissionRequest, [{ hooks: [{ type: 'command', command: 'their-own-hook' }] }]);
});

test('uninstall does nothing without a yes', (t) => {
  const { home, uninstall, hooks } = account(t);
  const before = hooks();

  assert.match(uninstall('\n'), /Nothing was removed\./);

  assert.equal(existsSync(join(home.received, 'photo.jpg')), true);
  assert.equal(hooks(), before);
});

test('a start-up entry belongs only to the copy it starts', () => {
  for (const platform of ['linux', 'darwin'] as const) {
    const moved = unitText({ node: '/n', main: '/m', home: '/data/a & b' }, platform);
    assert.equal(startsHome(moved, '/data/a & b', platform), true, platform);
    assert.equal(startsHome(moved, '/data/a', platform), false, platform);
    // One written without NUDGEDECK_HOME starts the default copy, not a moved one.
    assert.equal(startsHome(unitText({ node: '/n', main: '/m' }, platform), '/data/a', platform), false, platform);
  }
});

// Intent: update restarts the service. A macOS runner answered this way: "bootout" returned while the
// old service was still stopping, and "bootstrap" then failed with the error below.
test('macOS loads the start-up entry again only once the old service is gone', () => {
  let loaded = true;
  let looksLeft = Infinity;
  const done: string[] = [];
  loadAgent('gui/501', '/a/dev.nudgedeck.plist', ([verb, ...rest]) => {
    if (verb === 'bootout') looksLeft = 3;
    if (verb === 'print') {
      looksLeft -= 1;
      loaded = looksLeft > 0;
      if (!loaded) throw new Error('Could not find service');
    }
    if (verb === 'bootstrap') {
      if (loaded) throw new Error('Bootstrap failed: 5: Input/output error');
      done.push([verb, ...rest].join(' '));
    }
  });
  assert.deepEqual(done, ['bootstrap gui/501 /a/dev.nudgedeck.plist']);
});

test('update installs only a newer version, into the npm folder this copy came from', () => {
  assert.equal(newer('0.1.1', '0.1.0'), true);
  assert.equal(newer('0.10.0', '0.9.9'), true);
  assert.equal(newer('0.1.0', '0.1.0'), false);
  assert.equal(newer('0.1.0', '0.2.0'), false);
  assert.equal(newer('0.2.0', '0.2.0-rc.1'), true);
  assert.equal(installedPrefix('/home/sam/.npm-global/lib/node_modules/nudgedeck/'), '/home/sam/.npm-global');
  assert.equal(installedPrefix('/home/sam/code/nudgedeck/'), undefined);
});

test('the Claude Code plugin carries the package’s version, which is how Claude Code sees an update', () => {
  const version = (path: string): string => (JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as { version: string }).version;
  assert.equal(version('../plugins/claude-code/.claude-plugin/plugin.json'), version('../package.json'));
});

const RELEASES = 'https://github.com/farazyb/nudgedeck/releases';

/** GitHub's releases as update reads them: where "latest" leads, the checksum list and the package. */
function releases(newest: string, sums: (bytes: Buffer) => string) {
  const bytes = Buffer.from(`the package of ${newest}`);
  const asked: string[] = [];
  const get = async (url: string): Promise<Response> => {
    asked.push(url);
    if (url === `${RELEASES}/latest`) return new Response(null, { status: 302, headers: { location: `${RELEASES}/tag/v${newest}` } });
    if (url === `${RELEASES}/download/v${newest}/SHA256SUMS`) return new Response(sums(bytes));
    if (url === `${RELEASES}/download/v${newest}/nudgedeck-${newest}.tgz`) return new Response(new Uint8Array(bytes));
    return new Response(null, { status: 404 });
  };
  return { bytes, asked, get };
}

function updating(from: ReturnType<typeof releases>, prefix: string | undefined) {
  const installs: string[][] = [];
  const installed: Buffer[] = [];
  const said: string[] = [];
  const run = (_file: string, args: string[]): void => {
    installs.push(args);
    if (args[0] === 'install') installed.push(readFileSync(args.at(-1)!));
  };
  return { installs, installed, said, go: () => update('0.1.0', (text) => said.push(text), prefix, run, from.get) };
}

// As shasum writes it, for the package beside another file.
const right = (bytes: Buffer): string => `${'0'.repeat(64)}  notes.txt\n${createHash('sha256').update(bytes).digest('hex')}  nudgedeck-0.2.0.tgz\n`;

// Intent: an update command with checksums, and nothing installs someone else's package under this name.
test('update installs the newer release from this project’s GitHub, only when its checksum matches', async () => {
  const good = releases('0.2.0', right);
  const ours = updating(good, '/npm');
  await ours.go();
  assert.deepEqual(ours.installs[0].slice(0, 4), ['install', '--global', '--prefix', '/npm']);
  assert.deepEqual(ours.installed, [good.bytes]);
  assert.equal(ours.installs[1].at(-1), 'after-update');
  assert.equal(good.asked.every((url) => url.startsWith(`${RELEASES}/`)), true, good.asked.join(' '));

  const changed = updating(releases('0.2.0', () => `${'0'.repeat(64)}  nudgedeck-0.2.0.tgz\n`), '/npm');
  await assert.rejects(changed.go(), /does not match its checksum/);
  assert.deepEqual(changed.installs, []);

  const same = updating(releases('0.1.0', right), '/npm');
  await same.go();
  assert.deepEqual(same.installs, []);
  assert.deepEqual(same.said, ['NudgeDeck 0.1.0 is the newest version.']);
});

test('update leaves a copy run from a folder alone', async () => {
  const folder = updating(releases('0.2.0', right), undefined);
  await folder.go();
  assert.deepEqual(folder.installs, []);
  assert.match(folder.said[0], /not from an npm install/);
});

// Intent: the first lines of the README hold the exact install command, for the version they ship with.
test('the README installs the release of the package’s version', () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  const first = readFileSync(new URL('../README.md', import.meta.url), 'utf8').split('```')[1];
  assert.equal(first, `sh\nnpm install -g ${RELEASES}/download/v${version}/nudgedeck-${version}.tgz && nudgedeck setup\n`);
});

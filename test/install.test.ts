/*
 * First-release intent: an update command, a complete uninstall, and start-up at login only when
 * chosen. The journey in test/journey runs the installed package; these cover what it cannot.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { startsHome, unitText } from '../src/cli/autostart.ts';
import { installedPrefix, newer } from '../src/cli/install.ts';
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

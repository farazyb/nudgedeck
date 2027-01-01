import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { defaultHome } from '../core/paths.ts';

const LABEL = 'dev.nudgedeck';

export interface Launch {
  node: string;
  main: string;
  home?: string;
  /** Where macOS keeps what the service says; Linux keeps it in the journal. */
  log?: string;
}

export function unitFile(platform = process.platform, user = homedir()): string {
  return platform === 'darwin' ? join(user, 'Library', 'LaunchAgents', `${LABEL}.plist`) : join(user, '.config', 'systemd', 'user', 'nudgedeck.service');
}

const xml = (s: string): string => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const unit = (s: string): string => `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`;

export function unitText({ node, main, home, log }: Launch, platform = process.platform): string {
  if (platform === 'darwin') {
    const env = home ? `<key>EnvironmentVariables</key><dict><key>NUDGEDECK_HOME</key><string>${xml(home)}</string></dict>` : '';
    const output = log ? `<key>StandardErrorPath</key><string>${xml(log)}</string>` : '';
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(main)}</string><string>start</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
${env}
${output}
</dict></plist>
`;
  }
  return `[Unit]
Description=NudgeDeck: questions from AI tools on your phone
After=network-online.target

[Service]
ExecStart=${unit(node)} ${unit(main)} start
${home ? `Environment=${unit(`NUDGEDECK_HOME=${home}`)}\n` : ''}Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
}

const run = (command: string, args: string[]): void => {
  execFileSync(command, args, { stdio: 'pipe' });
};

type Launchctl = (args: string[]) => void;

/** macOS answers "bootout" before the service has stopped, and refuses to load it again until it has. */
export function loadAgent(domain: string, path: string, launchctl: Launchctl = (args) => run('launchctl', args)): void {
  const service = `${domain}/${LABEL}`;
  const answers = (args: string[]): boolean => {
    try {
      launchctl(args);
      return true;
    } catch {
      return false;
    }
  };
  answers(['bootout', service]); // it fails when nothing was loaded
  // "print" answers for as long as launchd holds the service; it kills one that has not stopped in 20 seconds.
  const end = Date.now() + 30_000;
  while (answers(['print', service]) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  launchctl(['bootstrap', domain, path]);
}

export function installAutostart(launch: Launch): void {
  const path = unitFile();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, unitText(launch));
  if (process.platform === 'darwin') {
    loadAgent(`gui/${process.getuid!()}`, path);
  } else {
    run('systemctl', ['--user', 'daemon-reload']);
    run('systemctl', ['--user', 'enable', 'nudgedeck']);
    // Also starts it; one already running takes up what setup or an update changed.
    run('systemctl', ['--user', 'restart', 'nudgedeck']);
  }
}

/** Whether a start-up entry's text starts the copy that keeps its files in `dir`. */
export function startsHome(text: string, dir: string, platform = process.platform): boolean {
  if (!text.includes('NUDGEDECK_HOME')) return dir === defaultHome({}, platform);
  return platform === 'darwin'
    ? text.includes(`<key>NUDGEDECK_HOME</key><string>${xml(dir)}</string>`)
    : text.includes(`Environment=${unit(`NUDGEDECK_HOME=${dir}`)}\n`);
}

/** Whether this computer starts that copy at login. */
export function autostarts(dir: string): boolean {
  const path = unitFile();
  return existsSync(path) && startsHome(readFileSync(path, 'utf8'), dir);
}

export function removeAutostart(): boolean {
  const path = unitFile();
  if (!existsSync(path)) return false;
  try {
    if (process.platform === 'darwin') run('launchctl', ['bootout', `gui/${process.getuid!()}/${LABEL}`]);
    else run('systemctl', ['--user', 'disable', '--now', 'nudgedeck']);
  } catch {
    /* it was not running; removing the file is what turns it off */
  }
  rmSync(path, { force: true });
  return true;
}

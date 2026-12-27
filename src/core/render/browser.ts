/* Finding a Chromium-family browser to draw with, and fetching a small one when there is none. */
import { accessSync, constants, existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import puppeteer, { type Browser } from 'puppeteer-core';

const COMMANDS = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser'];
const MAC = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
];

/** Installed browsers, best first. */
export function installedBrowsers(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string[] {
  const usable = (path: string): boolean => {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (platform === 'darwin') return MAC.filter(usable);
  const folders = (env.PATH ?? '').split(delimiter).filter(Boolean);
  return COMMANDS.flatMap((command) => folders.map((f) => join(f, command))).filter((p) => existsSync(p) && usable(p));
}

export function launch(executablePath: string): Promise<Browser> {
  // The sandbox stays on: what is drawn is untrusted. A pipe keeps the control channel off the network.
  return puppeteer.launch({
    executablePath,
    headless: true,
    pipe: true,
    args: [
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--no-first-run',
      '--no-default-browser-check',
      '--font-render-hinting=none',
    ],
  });
}

/** Downloads the headless build of Chromium into NudgeDeck's own folder. */
export async function downloadBrowser(folder: string): Promise<string> {
  const { Browser: Kind, detectBrowserPlatform, install, resolveBuildId } = await import('@puppeteer/browsers');
  const platform = detectBrowserPlatform();
  if (!platform) throw new Error('No browser can be downloaded for this computer. Install Chrome or Chromium.');
  const buildId = await resolveBuildId(Kind.CHROMEHEADLESSSHELL, platform, 'stable');
  const installed = await install({ browser: Kind.CHROMEHEADLESSSHELL, buildId, cacheDir: folder });
  return installed.executablePath;
}

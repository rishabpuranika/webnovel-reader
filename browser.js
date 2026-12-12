import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

export const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data');
// Cookies saved by `npm run login` (site logins, passed human checks).
export const LOGINS_FILE = path.join(DATA_DIR, 'logins.json');

// The OS part of Chrome's user-agent; Chrome itself reports these fixed values.
const OS_UA = {
  win32: 'Windows NT 10.0; Win64; x64',
  darwin: 'Macintosh; Intel Mac OS X 10_15_7',
  linux: 'X11; Linux x86_64',
};

// Other Chromium browsers to use when Google Chrome isn't installed (all Chrome underneath).
const PF = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
const FALLBACKS = {
  win32: PF.flatMap((dir) => [
    path.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(dir, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
  ]),
  darwin: [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  ],
  linux: ['/usr/bin/microsoft-edge', '/usr/bin/brave-browser', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
};

/**
 * Your installed Google Chrome, without your normal profile. Without Chrome: CHROME_PATH if set,
 * else Edge or Brave if installed. The Docker image sets CHROME_CHANNEL=chromium: Playwright's own
 * Chromium, which also exists for ARM Linux.
 */
// chromiumSandbox: Chrome's own sandbox, which Playwright leaves off unless asked. Novel sites are
// untrusted pages; with it on, a Chrome bug lands in a locked-down renderer, not in this process's
// user account. In Docker it needs seccomp_profile.json (see compose.yaml).
export async function launch({ headless }) {
  const options = { headless, chromiumSandbox: true };
  if (process.env.CHROME_PATH) {
    console.log(`Using ${process.env.CHROME_PATH} (CHROME_PATH)`);
    return chromium.launch({ ...options, executablePath: process.env.CHROME_PATH });
  }
  try {
    return await chromium.launch({ ...options, channel: process.env.CHROME_CHANNEL ?? 'chrome' });
  } catch (e) {
    const other = !process.env.CHROME_CHANNEL && (FALLBACKS[process.platform] ?? []).find((p) => fs.existsSync(p));
    if (!/is not found at|executable doesn't exist/i.test(e.message) || !other) throw e;
    console.log(`Google Chrome isn't installed; using ${other}`);
    return chromium.launch({ ...options, executablePath: other });
  }
}

/**
 * A clean context with only the saved logins. Use one per page load: Cloudflare stores its
 * verdict on a headless browser in a cookie, so a reused context gets challenged from the
 * second visit on.
 */
export function newContext(browser) {
  // Normal Chrome's user-agent, not "HeadlessChrome": the hidden browser must look like the
  // visible one used by `npm run login`, or the cookies from a passed site check stop working.
  const major = browser.version().split('.')[0];
  return browser.newContext({
    userAgent: `Mozilla/5.0 (${OS_UA[process.platform] ?? OS_UA.linux}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    bypassCSP: true, // lets us inject Readability into sites with a strict Content-Security-Policy
    storageState: fs.existsSync(LOGINS_FILE) ? LOGINS_FILE : undefined,
  });
}

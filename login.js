// npm run login -- https://www.webnovel.com
// Opens a visible Chrome so you can log in to a site or pass its "are you human" check
// yourself. The cookies are saved to data/logins.json and used by the hidden browser.
// Run it again for another site; earlier logins are kept.
import fs from 'node:fs';
import readline from 'node:readline/promises';
import { DATA_DIR, LOGINS_FILE, launch, newContext } from './browser.js';

const url = process.argv[2] ?? 'https://www.webnovel.com';
const browser = await launch({ headless: false });
const context = await newContext(browser);
const page = await context.newPage();
await page.goto(url).catch(() => {});

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
await rl.question('Log in or pass the check in the Chrome window, then press Enter here to save. ');
rl.close();

fs.mkdirSync(DATA_DIR, { recursive: true });
await context.storageState({ path: LOGINS_FILE });
await browser.close();
console.log(`Saved to ${LOGINS_FILE}. The running reader picks it up on the next page it opens.`);

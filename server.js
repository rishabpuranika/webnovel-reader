import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { DATA_DIR, launch, newContext } from './browser.js';
import {
  SOURCES,
  chapterTitle,
  checkUrl,
  countNewChapters,
  dropRepeatedTitle,
  fillChapterGaps,
  isPrivateHost,
  isTailscaleUrl,
  novelOf,
  novelPage,
  pickChapterLinks,
  pickSearchResults,
  readingStats,
  resolveNovel,
  searchUrl,
  tidyParagraphs,
  tocLink,
} from './lib.js';

const PORT = Number(process.env.PORT ?? 4100);
// Docker sets HOST=0.0.0.0 inside the container; the published port is still this computer only.
const HOST = process.env.HOST ?? '127.0.0.1';
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const LIBRARY_FILE = path.join(DATA_DIR, 'library.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.jsonl'); // one line per chapter opened
const PHONE_URL_FILE = path.join(DATA_DIR, 'phone-url');
const READABILITY = createRequire(import.meta.url).resolve('@mozilla/readability/Readability.js');
const SKIP_TYPES = new Set(['image', 'media', 'font']);
const CHALLENGE = /just a moment|attention required|verify you are human|security check|access denied|cloudflare/i;
const MAX_CACHED = 300;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    Object.assign(this, { status, extra });
  }
}

// ---------- hidden browser ----------

let browserPromise = null;

function browser() {
  browserPromise ??= launch({ headless: true }).then((b) => {
    b.on('disconnected', () => (browserPromise = null));
    return b;
  });
  browserPromise.catch(() => (browserPromise = null));
  return browserPromise;
}

/** A fresh page in its own clean context (see newContext). Close it with closePage. */
async function newPage() {
  const context = await newContext(await browser());
  await context.route('**/*', (route) => {
    const req = route.request();
    let host = '';
    try {
      host = new URL(req.url()).hostname;
    } catch {}
    // Also stops redirects and page scripts from reaching this machine or the local network.
    if (SKIP_TYPES.has(req.resourceType()) || isPrivateHost(host)) return route.abort();
    return route.continue();
  });
  return context.newPage();
}

const closePage = (page) => page.context().close().catch(() => {});

// One page at a time per site: bursts get the browser flagged by Cloudflare as a bot.
const siteQueues = new Map();

function oneAtATime(url, fn) {
  let host = '';
  try {
    host = new URL(url).hostname.replace(/^www\./, '');
  } catch {}
  const run = (siteQueues.get(host) ?? Promise.resolve()).then(fn, fn);
  siteQueues.set(host, run.catch(() => {}));
  return run;
}

const textLongerThan = (n) => (document.body?.innerText.length ?? 0) > n;

/** Open a site page and wait until `ready(arg)` is true in it (10 s max). Caller must closePage it. */
async function openPage(url, ready = textLongerThan, arg = 3000) {
  let href;
  try {
    href = checkUrl(url);
  } catch (e) {
    throw new HttpError(400, e.message);
  }
  const page = await newPage();
  try {
    page.response = await page.goto(href, { waitUntil: 'domcontentloaded', timeout: 30000 }); // for allLinks
    // A Cloudflare "Just a moment…" page often clears itself after a few seconds.
    if (CHALLENGE.test(await page.title())) {
      await page.waitForFunction((re) => !new RegExp(re, 'i').test(document.title), CHALLENGE.source, { timeout: 8000 }).catch(() => {});
    }
    await page.waitForFunction(ready, arg, { timeout: 10000 }).catch(() => {});
    if (CHALLENGE.test(await page.title())) {
      const site = new URL(href).origin;
      throw new HttpError(502, `${new URL(href).hostname} wants a human check.`, { blocked: true, site });
    }
    return page;
  } catch (e) {
    await closePage(page);
    if (e instanceof HttpError) throw e;
    const reason = e.message.split('\n')[0].replace(/^page\.goto: /, '').replace(/ at https?:\S+$/, '');
    throw new HttpError(502, `${new URL(href).hostname} didn't load (${reason}). The site may be down or blocking.`, {
      site: new URL(href).origin,
    });
  }
}

// ---------- chapters ----------

// Runs inside the site's page: Readability, then the text as [[{t, i?, b?}]] plus next/prev links.
function extractInPage() {
  const article = new Readability(document.cloneNode(true)).parse();
  if (!article) return null;
  const body = new DOMParser().parseFromString(article.content, 'text/html').body;
  const BLOCK = /^(P|DIV|H[1-6]|LI|BLOCKQUOTE|SECTION|ARTICLE|TR|HR|PRE|UL|OL|TABLE)$/;
  const paragraphs = [];
  let current = [];
  const flush = () => {
    if (current.length) paragraphs.push(current);
    current = [];
  };
  const walk = (node, i, b) => {
    for (const n of node.childNodes) {
      if (n.nodeType === Node.TEXT_NODE) {
        const t = n.textContent.replace(/\s+/g, ' ');
        if (t) current.push({ t, i, b });
      } else if (n.nodeType === Node.ELEMENT_NODE) {
        const tag = n.tagName;
        if (tag === 'BR') {
          flush();
          continue;
        }
        const block = BLOCK.test(tag);
        if (block) flush();
        walk(n, i || tag === 'EM' || tag === 'I' || n.style.fontStyle === 'italic', b || tag === 'STRONG' || tag === 'B' || /^H\d$/.test(tag));
        if (block) flush();
      }
    }
  };
  walk(body, false, false);
  flush();

  const here = location.href.split('#')[0];
  const usable = (a) => a.href.startsWith('http') && a.href.split('#')[0] !== here;
  const links = [...document.querySelectorAll('a[href]')].filter(usable);
  const label = (a) => `${a.textContent} ${a.getAttribute('aria-label') ?? ''} ${a.title}`.trim();
  const find = (rel, textRe, attrRe) =>
    (
      links.find((a) => a.relList.contains(rel)) ??
      links.find((a) => textRe.test(label(a))) ??
      links.find((a) => attrRe.test(`${a.id} ${a.className}`))
    )?.href ?? null;
  const head = (rel) => document.querySelector(`link[rel~="${rel}"][href]`)?.href ?? null;
  return {
    title: article.title || document.title,
    paragraphs,
    next: find('next', /^(next( chapter)?\b|下一章)|[›»→]\s*$/i, /next/i),
    prev: find('prev', /^(prev(ious)?( chapter)?\b|上一章)|^\s*[‹«←]/i, /prev/i),
    headNext: head('next'), // WebNovel has no next/prev <a>, only <link rel> in <head>
    headPrev: head('prev'),
  };
}

async function loadChapter(url) {
  const page = await openPage(url);
  try {
    await page.addScriptTag({ path: READABILITY });
    const raw = await page.evaluate(extractInPage);
    const paragraphs = tidyParagraphs(raw?.paragraphs);
    if (paragraphs.flat().reduce((n, r) => n + r.t.length, 0) < 300) {
      throw new HttpError(502, "Couldn't find chapter text on that page.", { site: new URL(url).origin });
    }
    const finalUrl = page.url();
    const { novelUrl, novelTitle } = resolveNovel(finalUrl, await allLinks(page));
    const ownNovel = novelOf(finalUrl).novelUrl;
    const httpUrl = (v) => {
      try {
        return typeof v === 'string' && /^https?:$/.test(new URL(v).protocol) ? new URL(v) : null;
      } catch {
        return null;
      }
    };
    // A page link must stay in this novel ("prev" on chapter 1 often points to the novel page).
    const pageLink = (v) => (httpUrl(v) && novelOf(v).novelUrl === ownNovel ? v : null);
    // A <link rel> in <head> is the site saying "this is the next chapter": same site is enough.
    const headLink = (v) => (httpUrl(v)?.hostname === new URL(finalUrl).hostname ? v : null);
    const fullTitle = String(raw.title ?? '').trim().slice(0, 300);
    return {
      url: finalUrl,
      title: chapterTitle(fullTitle, novelTitle),
      novelUrl,
      novelTitle,
      paragraphs: dropRepeatedTitle(paragraphs, fullTitle),
      next: pageLink(raw.next) ?? headLink(raw.headNext),
      prev: pageLink(raw.prev) ?? headLink(raw.headPrev),
    };
  } finally {
    await closePage(page);
  }
}

const chapters = new Map(); // url -> Promise<chapter>, oldest first

function getChapter(url) {
  let p = chapters.get(url);
  if (!p) {
    p = oneAtATime(url, () => loadChapter(url));
    chapters.set(url, p);
    // Forget failures, and the latest chapter: its Next appears once the site publishes more.
    const forget = () => chapters.get(url) === p && chapters.delete(url);
    p.then((ch) => ch.next || forget(), forget);
    if (chapters.size > MAX_CACHED) chapters.delete(chapters.keys().next().value);
  }
  return p;
}

// ---------- search and novel pages ----------

/** Links on the page now, plus those in the HTML as served: scripts may trim long lists (Royal Road keeps 20). */
async function allLinks(page) {
  const served = (await page.response?.text().catch(() => '')) ?? '';
  return page.evaluate((html) => {
    const pick = (root, text) => [...root.querySelectorAll('a[href]')].map((a) => ({ href: a.href, text: text(a) }));
    // Served HTML isn't laid out, so innerText has no line breaks; put one between child elements
    // instead, so "12 / Title / 4 months ago" rows still split into lines.
    const lines = (a) => [...a.childNodes].map((n) => n.textContent.trim()).filter(Boolean).join('\n');
    const served = html ? pick(new DOMParser().parseFromString(html, 'text/html'), lines) : [];
    return [...pick(document, (a) => a.innerText), ...served];
  }, served);
}

async function search(q, index) {
  const source = SOURCES[index];
  if (!source) throw new HttpError(404, 'Unknown source.');
  const word = q.toLowerCase().split(/\s+/).find(Boolean) ?? '';
  const hasResult = (w) => [...document.links].some((a) => a.textContent.toLowerCase().includes(w));
  const page = await openPage(searchUrl(source, q), hasResult, word);
  try {
    return pickSearchResults(await allLinks(page), q, page.url());
  } finally {
    await closePage(page);
  }
}

/**
 * Lists shown 40 at a time behind a range dropdown ("C.1 - C.40", "C.41 - C.80"…, FreeWebNovel):
 * pick each range in turn, wait for the list to change, and collect its chapter links. Also
 * returns the last chapter number the ranges name, for when the site refuses to load them.
 */
async function rangePages(page, prefix) {
  const RANGE = /\d+\s*[-–~]\s*\w*\.?\s*\d+/;
  const { pages, last } = await page
    .evaluate((re) => {
      const sel = [...document.querySelectorAll('select')].find(
        (s) => s.options.length > 1 && [...s.options].every((o) => new RegExp(re).test(o.textContent)),
      );
      if (!sel) return { pages: 0, last: 0 };
      sel.dataset.readerRange = '1';
      const last = Math.max(...[...sel.options].flatMap((o) => o.textContent.match(/\d+/g).map(Number)));
      return { pages: sel.options.length, last };
    }, RANGE.source)
    .catch(() => ({ pages: 0, last: 0 }));
  const links = [];
  const chapterHrefs = (p) => [...document.links].filter((a) => a.pathname.startsWith(p)).map((a) => a.href).join(' ');
  for (let i = 0; i < Math.min(pages, 150); i++) {
    const before = await page.evaluate(chapterHrefs, prefix).catch(() => null);
    const picked = await page
      .evaluate((i) => {
        const sel = document.querySelector('select[data-reader-range]');
        if (!sel || sel.selectedIndex === i) return false;
        sel.selectedIndex = i;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }, i)
      .catch(() => false);
    if (picked) {
      const changed = await page
        // Done when a chapter link that wasn't there before shows up.
        .waitForFunction(([p, b]) => [...document.links].some((a) => a.pathname.startsWith(p) && !b.includes(a.href)), [prefix, `${before} `], {
          timeout: 5000,
        })
        .then(() => true, () => false);
      if (!changed) break; // the site refused (Cloudflare) or stopped answering: keep what we have
    }
    links.push(...(await page.evaluate(() => [...document.links].map((a) => ({ href: a.href, text: a.innerText }))).catch(() => [])));
  }
  return { links, last };
}

async function novel(url) {
  const { novelUrl, novelTitle } = novelPage(url);
  const prefix = `${new URL(novelUrl).pathname}/`;
  const hasChapters = (p) => [...document.links].filter((a) => a.pathname.startsWith(p)).length > 5;
  // On the novel's own page, a link to a separate chapter list (WebNovel) means: stop waiting.
  const hasChaptersOrList = (p) =>
    [...document.links].filter((a) => a.pathname.startsWith(p)).length > 5 ||
    [...document.links].some((a) => /\/(chapters?|catalog|toc|contents|chapter-list)\/?$/i.test(a.pathname));
  let page = await openPage(url, hasChaptersOrList, prefix);
  try {
    const h1 = (await page.locator('h1').first().textContent({ timeout: 1000 }).catch(() => ''))?.trim();
    let links = await allLinks(page);
    const toc = tocLink(links, novelUrl);
    if (pickChapterLinks(links, novelUrl).length < 5 && toc) {
      await closePage(page);
      page = await openPage(toc, hasChapters, prefix);
      links = links.concat(await allLinks(page));
    } else if (pickChapterLinks(links, novelUrl).length < 5) {
      // Lists behind a "Chapters" tab and collapsed volumes (Wuxiaworld): open them, then wait
      // until the number of links stops growing.
      await page
        .evaluate(() => [...document.querySelectorAll('a, button, [role=tab]')].find((e) => /^chapters?$/i.test(e.textContent.trim()))?.click())
        .catch(() => {});
      await page.waitForTimeout(1500);
      await page.evaluate(() => document.querySelectorAll('[aria-expanded="false"]').forEach((e) => e.click())).catch(() => {});
      const settled = () => {
        const same = document.links.length === window.readerLinkCount;
        window.readerLinkCount = document.links.length;
        return same;
      };
      await page.waitForFunction(settled, null, { polling: 1000, timeout: 10000 }).catch(() => {});
      links = links.concat(await allLinks(page).catch(() => []));
    }
    const ranges = await rangePages(page, prefix);
    const chapters = fillChapterGaps(pickChapterLinks(links.concat(ranges.links), novelUrl), ranges.last);
    // shortcut: lists split across separate page URLs (?page=2 links) still show only the first page.
    return { novelUrl, novelTitle: h1 && h1.length < 150 ? h1 : novelTitle, chapters };
  } finally {
    await closePage(page);
  }
}

// ---------- library (shared by every device, which is the sync) ----------

let library = {};
try {
  library = JSON.parse(fs.readFileSync(LIBRARY_FILE, 'utf8'));
} catch (e) {
  // A corrupt file stops the server instead of being overwritten with an empty library.
  if (e.code !== 'ENOENT') throw new Error(`${LIBRARY_FILE} is unreadable (${e.message}). Fix or move it, then restart.`);
}

// shortcut: the whole log stays in memory (~200 bytes a chapter); trim the file if it ever gets huge.
const history = [];
try {
  for (const line of fs.readFileSync(HISTORY_FILE, 'utf8').split('\n')) {
    try {
      if (line) history.push(JSON.parse(line));
    } catch {} // a half-written last line after a crash
  }
} catch (e) {
  if (e.code !== 'ENOENT') throw e;
}

function logRead({ updatedAt, novelUrl, novelTitle, chapterUrl, chapterTitle }) {
  const event = { at: updatedAt, novelUrl, novelTitle, chapterUrl, chapterTitle };
  history.push(event);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.appendFileSync(HISTORY_FILE, `${JSON.stringify(event)}\n`);
}

/** Recently opened chapters, newest first, each chapter once. */
function recentHistory(limit) {
  const seen = new Set();
  const out = [];
  for (let i = history.length - 1; i >= 0 && out.length < limit; i--) {
    if (seen.has(history[i].chapterUrl)) continue;
    seen.add(history[i].chapterUrl);
    out.push(history[i]);
  }
  return out;
}

function saveLibrary() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${LIBRARY_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(library, null, 2));
  fs.renameSync(tmp, LIBRARY_FILE); // atomic: a crash leaves the old file, never half a file
}

const shortString = (v, max = 2000) => (typeof v === 'string' && v.length <= max ? v : undefined);

function saveProgress(body) {
  const novelUrl = shortString(body?.novelUrl);
  if (!novelUrl || !/^https?:\/\//.test(novelUrl)) throw new HttpError(400, 'novelUrl is required.');
  const updatedAt = Number.isFinite(body.updatedAt) ? Math.min(body.updatedAt, Date.now()) : Date.now();
  const existing = library[novelUrl];
  // Progress queued offline on the phone must not overwrite newer progress from the laptop.
  if (existing && existing.updatedAt > updatedAt) return existing;
  const fields = {
    novelTitle: shortString(body.novelTitle, 300),
    chapterUrl: shortString(body.chapterUrl),
    chapterTitle: shortString(body.chapterTitle, 300),
    scroll: Number.isFinite(body.scroll) ? Math.min(Math.max(body.scroll, 0), 1) : undefined,
    caughtUp: typeof body.caughtUp === 'boolean' ? body.caughtUp : undefined, // on the latest chapter
  };
  const entry = { ...existing, novelUrl, ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)), updatedAt };
  const opened = fields.chapterUrl && fields.chapterUrl !== existing?.chapterUrl;
  if (opened) {
    delete entry.newChapters; // counted from the old chapter
    delete entry.checkedAt;
  }
  library[novelUrl] = entry;
  saveLibrary();
  if (opened) logRead(entry);
  return entry;
}

// ---------- new chapters for novels you have caught up on ----------

const CHECK_MAX_AGE = 15 * 60 * 1000; // when the library is opened
const CHECK_INTERVAL = 60 * 60 * 1000; // in the background while the server runs
let checking = null;

function checkUpdates(maxAge) {
  checking ??= (async () => {
    const due = Object.values(library).filter((e) => e.caughtUp && e.chapterUrl && Date.now() - (e.checkedAt ?? 0) > maxAge);
    await Promise.all(
      due.map(async (e) => {
        const count = await countNewChapters(e.chapterUrl, getChapter).catch(() => null); // site down: keep the old count
        const current = library[e.novelUrl];
        if (current?.chapterUrl !== e.chapterUrl) return; // read on meanwhile
        current.checkedAt = Date.now();
        if (count !== null) current.newChapters = count;
        saveLibrary();
      }),
    );
  })().finally(() => (checking = null));
  return checking;
}

setInterval(() => checkUpdates(CHECK_INTERVAL - 5 * 60 * 1000), CHECK_INTERVAL).unref();

// ---------- site status ----------

const STATUS_SITES = [...SOURCES.map((s) => ({ name: s.name, url: new URL(s.search).origin })), { name: 'Wuxiaworld', url: 'https://www.wuxiaworld.com' }];
const STATUS_MAX_AGE = 10 * 60 * 1000;
let status = null; // { at, promise }

/** Can each site be opened right now? Cached for 10 minutes. */
function siteStatus(fresh) {
  if (fresh || !status || Date.now() - status.at > STATUS_MAX_AGE) {
    const check = async (site) => {
      const started = Date.now();
      try {
        await closePage(await oneAtATime(site.url, () => openPage(site.url, textLongerThan, 500)));
        return { ...site, state: 'ok', ms: Date.now() - started };
      } catch (e) {
        return { ...site, state: e.extra?.blocked ? 'check' : 'down', message: e.message };
      }
    };
    status = { at: Date.now(), promise: Promise.all(STATUS_SITES.map(check)) };
  }
  return status.promise.then((sites) => ({ checkedAt: status.at, sites }));
}

// ---------- phone address (Help page) ----------

// Written by start-mac.command, or by the app when a phone opens it through Tailscale.
const readPhoneUrl = () => {
  try {
    const url = fs.readFileSync(PHONE_URL_FILE, 'utf8').trim();
    return isTailscaleUrl(url) ? url : null;
  } catch {
    return null;
  }
};

// ---------- HTTP ----------

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 64 * 1024) throw new HttpError(413, 'Body too large.');
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError(400, 'Body must be JSON.');
  }
}

function serveStatic(res, pathname) {
  const file = path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : path.normalize(pathname));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, { error: 'Not found' });
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { error: 'Not found' });
    send(res, 200, data, MIME[path.extname(file)] ?? 'application/octet-stream');
  });
}

async function handle(req, res) {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  const q = (name) => {
    const v = searchParams.get(name);
    if (!v) throw new HttpError(400, `${name} is required.`);
    return v;
  };

  if (req.method === 'GET' && pathname === '/api/chapter') {
    const chapter = await getChapter(q('url'));
    if (chapter.next) getChapter(chapter.next).catch(() => {}); // prefetch so Next feels instant
    return send(res, 200, chapter);
  }
  if (req.method === 'GET' && pathname === '/api/sources') return send(res, 200, SOURCES.map((s) => s.name));
  if (req.method === 'GET' && pathname === '/api/search') {
    const index = Number(q('source'));
    return send(res, 200, await oneAtATime(SOURCES[index]?.search, () => search(q('q'), index)));
  }
  if (req.method === 'GET' && pathname === '/api/novel') return send(res, 200, await oneAtATime(q('url'), () => novel(q('url'))));
  if (req.method === 'GET' && (pathname === '/api/library' || pathname === '/api/updates')) {
    if (pathname === '/api/updates') await checkUpdates(CHECK_MAX_AGE); // slow: opens chapter pages
    return send(res, 200, Object.values(library).sort((a, b) => b.updatedAt - a.updatedAt));
  }
  if (req.method === 'POST' && pathname === '/api/progress') return send(res, 200, saveProgress(await readJson(req)));
  if (req.method === 'GET' && pathname === '/api/history') return send(res, 200, recentHistory(200));
  if (req.method === 'GET' && pathname === '/api/stats') {
    const tz = Number(searchParams.get('tz'));
    return send(res, 200, readingStats(history, Date.now(), Number.isFinite(tz) && Math.abs(tz) <= 840 ? tz : 0));
  }
  if (req.method === 'GET' && pathname === '/api/status') return send(res, 200, await siteStatus(searchParams.has('fresh')));
  if (req.method === 'GET' && pathname === '/api/phone') return send(res, 200, { phoneUrl: readPhoneUrl() });
  if (req.method === 'POST' && pathname === '/api/phone') {
    const { phoneUrl } = await readJson(req);
    if (!isTailscaleUrl(phoneUrl)) throw new HttpError(400, 'Not a Tailscale address.');
    if (phoneUrl !== readPhoneUrl()) fs.writeFileSync(PHONE_URL_FILE, phoneUrl);
    return send(res, 200, { phoneUrl });
  }
  if (req.method === 'GET' && pathname === '/api/phone-qr.svg') {
    const url = readPhoneUrl();
    if (!url) throw new HttpError(404, 'No phone address yet.');
    return send(res, 200, await QRCode.toString(url, { type: 'svg', margin: 2 }), 'image/svg+xml');
  }
  if (req.method === 'DELETE' && pathname === '/api/library') {
    delete library[q('novel')];
    saveLibrary();
    return send(res, 200, { ok: true });
  }
  if (req.method === 'GET' && !pathname.startsWith('/api/')) return serveStatic(res, pathname);
  send(res, 404, { error: 'Not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (!(e instanceof HttpError)) console.error(e);
    send(res, e.status ?? 500, { error: e.message, ...e.extra });
  });
});

// Keep the computer from idle-sleeping while the server runs, so the phone can reach it.
// The helper waits on this process and exits with it.
function keepAwake() {
  const pid = String(process.pid);
  // ES_CONTINUOUS | ES_SYSTEM_REQUIRED = 2147483649: "no idle sleep" until this helper exits.
  const windows = `$k = Add-Type -Name Power -Namespace Reader -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
$null = $k::SetThreadExecutionState(2147483649)
Wait-Process -Id ${pid}`;
  const helper = {
    darwin: ['caffeinate', ['-i', '-w', pid]],
    // -EncodedCommand avoids Windows command-line quoting entirely.
    win32: ['powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windows, 'utf16le').toString('base64')]],
  }[process.platform];
  if (!helper) return;
  spawn(...helper, { stdio: 'ignore', windowsHide: true })
    .on('error', () => console.log("Couldn't stop the computer from sleeping; set it to never sleep while plugged in."))
    .unref();
}

// Only this computer can connect. The phone comes in through `tailscale serve` (see README).
server.listen(PORT, HOST, () => {
  keepAwake();
  console.log(`Webnovel Reader: http://localhost:${PORT}`);
  console.log('Phone: run `npm run remote` once, then open the https://<computer>.<tailnet>.ts.net address it prints.');
});

// Playwright handles SIGTERM by closing Chrome but leaves the HTTP server running.
process.on('SIGTERM', () => process.exit(0));

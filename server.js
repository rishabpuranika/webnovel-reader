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
  searchTemplate,
  searchUrl,
  tidyParagraphs,
  tocLink,
} from './lib.js';

const PORT = Number(process.env.PORT ?? 4100);
// Docker sets HOST=0.0.0.0 inside the container; the published port is still this computer only.
const HOST = process.env.HOST ?? '127.0.0.1';
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const LIBRARY_FILE = path.join(DATA_DIR, 'library.json');
const SITES_FILE = path.join(DATA_DIR, 'sites.json'); // sites added in the app: [{name, url, search}]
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

// ---------- sites added in the app (searched and status-checked like the built-in ones) ----------

let userSites = [];
try {
  userSites = JSON.parse(fs.readFileSync(SITES_FILE, 'utf8')).filter((s) => s?.name && searchTemplate(s.search));
} catch (e) {
  if (e.code !== 'ENOENT') console.error(`${SITES_FILE} is unreadable (${e.message}); starting with no added sites.`);
}

const allSources = () => [...SOURCES, ...userSites.map((s) => ({ ...s, custom: true }))];
const findSource = (name) => allSources().find((s) => s.name.toLowerCase() === String(name).toLowerCase());

function saveSites() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${SITES_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(userSites, null, 2));
  fs.renameSync(tmp, SITES_FILE);
  status = null; // the status page lists the sites
}

/**
 * Add a site from a link the user pasted: a results page for "test" (or a template with {q}),
 * or the site itself, whose search box is then looked for on the page.
 */
async function addSite({ url, name } = {}) {
  let href;
  try {
    href = checkUrl(String(url ?? '').trim());
  } catch (e) {
    throw new HttpError(400, e.message);
  }
  let search = searchTemplate(href);
  if (!search) {
    const page = await oneAtATime(href, () => openPage(href, textLongerThan, 500));
    try {
      // A GET form with a text box: its address, its other fields, and the box as {q}.
      const found = await page.evaluate(() => {
        for (const form of document.forms) {
          if ((form.method || 'get').toLowerCase() !== 'get') continue;
          const box = form.querySelector('input[type=search][name], input[type=text][name], input:not([type])[name]');
          if (!box) continue;
          const u = new URL(form.getAttribute('action') || location.href, location.href);
          u.search = '';
          for (const el of form.querySelectorAll('input[type=hidden][name]')) u.searchParams.set(el.name, el.value);
          u.searchParams.set(box.name, 'READERQUERY');
          return u.href;
        }
        return null;
      });
      if (found) search = found.replace('READERQUERY', '{q}');
    } finally {
      await closePage(page);
    }
  }
  if (!search || !searchTemplate(search)) {
    throw new HttpError(400, "Couldn't find a search box on that site. Search the site for the word test, then paste the address of the results page.");
  }
  try {
    checkUrl(searchUrl({ search }, 'test'));
  } catch (e) {
    throw new HttpError(400, e.message);
  }
  const host = new URL(search).hostname.replace(/^www\./, '');
  const site = { name: String(name ?? '').trim().slice(0, 40) || host, url: href, search };
  if (findSource(site.name)) throw new HttpError(409, `There's already a site called ${site.name}.`);
  if (allSources().some((s) => new URL(s.search).hostname.replace(/^www\./, '') === host)) {
    throw new HttpError(409, `${host} is already searched.`);
  }
  userSites.push(site);
  saveSites();
  return site;
}

function removeSite(name) {
  const before = userSites.length;
  userSites = userSites.filter((s) => s.name.toLowerCase() !== String(name).toLowerCase());
  if (userSites.length === before) throw new HttpError(404, 'No added site by that name (built-in sites stay).');
  saveSites();
}

async function search(q, source) {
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
 * Lists shown 40 at a time behind a range dropdown ("C.1 - C.40", "C.41 - C.80"…, FreeWebNovel).
 * Picks the second range to see which request the page makes for it, then makes that request for
 * every page itself, each in a fresh context: Cloudflare challenges a headless browser from its
 * second request in a context on, which is what the page's own request always is. Also returns
 * the last chapter number the ranges name, for fillChapterGaps when the site refuses anyway.
 */
// The pages fetched so far for each novel ({links, last, size}). Lists only grow at the end, so a
// later visit fetches only the pages past what's here: a 7,000-chapter list costs ~30 s once
// (mostly waiting out the site's rate limit), not every time. Kept until the server restarts.
const rangeCache = new Map();

async function rangePages(page, key) {
  const RANGE = /\d+\s*[-–~]\s*\w*\.?\s*\d+/;
  const none = { links: [], last: 0 };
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
    .catch(() => none);
  if (!pages) return none;
  const known = rangeCache.get(key);
  if (known && known.last >= last) return { links: known.links, last };

  const asked = page.waitForRequest((r) => ['xhr', 'fetch', 'document'].includes(r.resourceType()), { timeout: 5000 }).catch(() => null);
  await page
    .evaluate(() => {
      const sel = document.querySelector('select[data-reader-range]');
      sel.selectedIndex = 1;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })
    .catch(() => {});
  const request = await asked;
  if (!request) return { links: [], last };
  const u = new URL(request.url());
  const keys = [...u.searchParams.keys()];
  const pageKey = keys.find((k) => /^(page|p|pg|pageno)$/i.test(k) && u.searchParams.get(k) === '2');
  if (!pageKey || u.hostname !== new URL(page.url()).hostname) return { links: [], last };
  // Ask for big pages where the site takes a size (FreeWebNovel allows up to 200).
  const sizeKey = keys.find((k) => /^(page_?size|per_?page|limit|size)$/i.test(k));
  if (sizeKey) u.searchParams.set(sizeKey, '200');
  const size = sizeKey ? 200 : Math.ceil(last / pages);
  const count = Math.min(Math.ceil(last / size), 300);

  // One page of the list. On "429 Too Many Requests" (FreeWebNovel allows ~16 quick requests),
  // wait as long as the site asks, a few times.
  const fetchPage = async (n, tries = 5) => {
    const at = new URL(u);
    at.searchParams.set(pageKey, String(n));
    const p = await newPage();
    try {
      const res = await p.goto(at.href, { waitUntil: 'domcontentloaded', timeout: 20000 });
      if (res?.status() === 429 && tries > 1) {
        await closePage(p);
        const wait = Math.min(Number(res.headers()['retry-after']) || 3, 15);
        await new Promise((r) => setTimeout(r, wait * 1000));
        return fetchPage(n, tries - 1);
      }
      if (!res?.ok()) return [];
      // The answer is HTML, or JSON with the list's HTML inside (FreeWebNovel: {html, totalPage…}).
      return await page.evaluate(
        ([text, base]) => {
          let htmls = [text];
          try {
            const found = [];
            const walk = (v) => (typeof v === 'string' ? v.includes('<a') && found.push(v) : v && typeof v === 'object' && Object.values(v).forEach(walk));
            walk(JSON.parse(text));
            htmls = found;
          } catch {}
          return htmls.flatMap((h) => {
            const doc = new DOMParser().parseFromString(h, 'text/html');
            const b = doc.createElement('base');
            b.href = base;
            doc.head.append(b);
            return [...doc.querySelectorAll('a[href]')].map((a) => ({ href: a.href, text: a.textContent.trim() }));
          });
        },
        [await res.text(), at.href],
      );
    } catch {
      return [];
    } finally {
      await closePage(p);
    }
  };
  // Known pages are reused; the last known one is fetched again, since it may have been part-full.
  const reuse = known?.size === size;
  const links = reuse ? [...known.links] : [];
  let next = reuse ? Math.max(1, Math.ceil(known.last / size)) : 1;
  let complete = true;
  // A few at a time: a 7,000-chapter novel is ~37 pages, and a big burst looks like a bot.
  await Promise.all(
    Array.from({ length: Math.min(3, count) }, async () => {
      while (next <= count) {
        const got = await fetchPage(next++);
        if (!got.length) complete = false;
        links.push(...got);
      }
    }),
  );
  // Only a list with no missing pages is worth keeping; otherwise try again next time.
  if (complete) rangeCache.set(key, { links, last, size });
  if (rangeCache.size > 50) rangeCache.delete(rangeCache.keys().next().value);
  return { links, last };
}

// Long lists take a few seconds (FreeWebNovel: ~37 pages for 7,000 chapters), and the contents
// get opened again and again while reading: keep each list for a while.
const novels = new Map();
const NOVEL_TTL = 15 * 60 * 1000;

function novelCached(url) {
  const key = novelPage(url).novelUrl;
  const hit = novels.get(key);
  if (hit && Date.now() - hit.at < NOVEL_TTL) return hit.p;
  const p = oneAtATime(url, () => novel(url));
  novels.set(key, { p, at: Date.now() });
  // Forget failures and empty lists (a site's error page), so the next visit tries again.
  const forget = () => novels.get(key)?.p === p && novels.delete(key);
  p.then((n) => n.chapters.length || forget(), forget);
  if (novels.size > 30) novels.delete(novels.keys().next().value);
  return p;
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
    const ranges = await rangePages(page, novelUrl);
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

// Every searched site (added ones at the address they were added with), plus Wuxiaworld.
const statusSites = () => [
  ...allSources().map((s) => ({ name: s.name, url: s.url ?? new URL(s.search).origin, ...(s.custom && { custom: true }) })),
  { name: 'Wuxiaworld', url: 'https://www.wuxiaworld.com' },
];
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
    status = { at: Date.now(), promise: Promise.all(statusSites().map(check)) };
  }
  const { at, promise } = status;
  return promise.then((sites) => ({ checkedAt: at, sites }));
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
  if (req.method === 'GET' && pathname === '/api/sources') {
    return send(res, 200, allSources().map((s) => ({ name: s.name, ...(s.custom && { custom: true }) })));
  }
  if (req.method === 'GET' && pathname === '/api/search') {
    const source = findSource(q('source'));
    if (!source) throw new HttpError(404, 'Unknown source.');
    return send(res, 200, await oneAtATime(source.search, () => search(q('q'), source)));
  }
  if (req.method === 'POST' && pathname === '/api/sites') return send(res, 200, await addSite(await readJson(req)));
  if (req.method === 'DELETE' && pathname === '/api/sites') return send(res, 200, (removeSite(q('name')), { ok: true }));
  if (req.method === 'GET' && pathname === '/api/novel') return send(res, 200, await novelCached(q('url')));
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

// Pure helpers for server.js. No I/O, so they are easy to test.

// Search pages of the sites the app can search. {q} is replaced by the query.
// shortcut: these sites move domains often; when one stops answering, fix its URL here.
// Not listed: Wuxiaworld (its search runs only inside its app) and Scribble Hub (blocks
// automated search). Their chapters still open fine from a pasted or shared link.
export const SOURCES = [
  { name: 'NovelBin', search: 'https://novelbin.com/search?keyword={q}' },
  { name: 'FreeWebNovel', search: 'https://freewebnovel.com/search?keyword={q}' },
  { name: 'NovelFire', search: 'https://novelfire.net/search?keyword={q}' },
  { name: 'WebNovel', search: 'https://www.webnovel.com/search?keywords={q}' },
  { name: 'Royal Road', search: 'https://www.royalroad.com/fictions/search?title={q}' },
];

export const searchUrl = (source, q) => source.search.replace('{q}', encodeURIComponent(q));

/**
 * A site's search template from the address of its results page for the word "test"
 * ("https://x.com/search?q=test" → "https://x.com/search?q={q}"), or one already holding {q}.
 * Null when the address has neither.
 */
export function searchTemplate(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (raw.includes('{q}')) return raw;
  for (const [k, v] of u.searchParams) {
    if (v.toLowerCase() !== 'test') continue;
    u.searchParams.set(k, 'READERQUERY');
    return u.href.replace('READERQUERY', '{q}');
  }
  const segs = u.pathname.split('/');
  const i = segs.findIndex((s) => s.toLowerCase() === 'test');
  if (i < 0) return null;
  segs[i] = 'READERQUERY';
  u.pathname = segs.join('/');
  return u.href.replace('READERQUERY', '{q}');
}

// A path segment that names a chapter: "chapter", "chapter-12", "mw-chapter-1", "ch_5", "episode-3".
const CHAPTER_SEG = /^chapter$|chap(ter)?[-_ ]?\d|^ch[-_.]?\d|^ep(isode)?[-_]?\d/i;

export const isChapterPath = (path) => path.split('/').some((s) => CHAPTER_SEG.test(s));

function titleFromSlug(slug) {
  return slug
    .replace(/\.html?$/i, '')
    .replace(/[-_]\d{4,}$/, '') // webnovel: lord-of-the-mysteries_11022733006234505
    .replace(/^\d+-/, '') // scribblehub: 123456-name
    .split(/[-_+]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');
}

/** The novel a chapter URL belongs to: the path up to the first chapter-looking segment. */
export function novelOf(chapterUrl) {
  const u = new URL(chapterUrl);
  const segs = u.pathname.split('/').filter(Boolean);
  const i = segs.findIndex((s) => CHAPTER_SEG.test(s));
  // No chapter-looking segment (webnovel: /book/<novel>/<chapter-title>_<id>): drop the last one.
  const keep = segs.slice(0, i === -1 ? Math.max(segs.length - 1, 0) : i);
  return {
    novelUrl: `${u.origin}/${keep.join('/')}`,
    novelTitle: titleFromSlug(keep.at(-1) ?? u.hostname),
  };
}

/** Same shape as novelOf, for a novel's own page (search result, library "Chapters"). */
export function novelPage(pageUrl) {
  const u = new URL(pageUrl);
  const segs = u.pathname.replace(/\.html?$/i, '').split('/').filter(Boolean);
  return { novelUrl: `${u.origin}/${segs.join('/')}`, novelTitle: titleFromSlug(segs.at(-1) ?? u.hostname) };
}

const NOVEL_DOMAIN = /[\w-]*n[o0]vel[\w-]*\s*\.\s*(com|c0m|net|org|me|co|io|xyz)\b/i;
const DOMAIN = /\b\w[\w-]*\s*\.\s*(com|c0m|net|org|me|co|io|xyz)\b/i;
const CALL = /\b(read|find|visit|updated?|source|uploaded|discover)\b/i;
const BOILERPLATE = /best (novel )?reading experience|report (chapter )?errors?|report this chapter/i;

/** Watermark lines aggregator sites inject into chapters. Long paragraphs are always story text. */
export function isJunk(text) {
  if (text.length >= 200) return false;
  return NOVEL_DOMAIN.test(text) || (DOMAIN.test(text) && CALL.test(text)) || BOILERPLATE.test(text);
}

const PRIVATE_V4 = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.)/;
const PRIVATE_V6 = /^\[(::1?|f[cd]|fe80)/i;

/** Hostnames the hidden browser must never open: this machine and the local network. */
export function isPrivateHost(hostname) {
  return (
    hostname === 'localhost' ||
    /\.(localhost|local|internal|lan|home)$/i.test(hostname) ||
    PRIVATE_V4.test(hostname) ||
    PRIVATE_V6.test(hostname)
  );
}

/**
 * Validate a URL from the client before the browser opens it. Throws a readable error.
 * shortcut: a public DNS name that resolves to a private IP still passes; resolve and check
 * the IP first if this server is ever shared with other people.
 */
export function checkUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('That is not a valid link.');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http(s) links can be opened.');
  if (isPrivateHost(u.hostname)) throw new Error('Links to this computer or the local network are not allowed.');
  return u.href;
}

const sameSite = (a, b) => a.replace(/^www\./, '') === b.replace(/^www\./, '');
const clean = (text) => (text ?? '').replace(/\s+/g, ' ').trim();
// Cards and list rows put a number, rank or "4 years ago" on lines around the title.
const titleLine = (text) => (text ?? '').split('\n').map(clean).find((l) => /\p{L}/u.test(l)) ?? '';

function parse(href) {
  try {
    const u = new URL(href);
    u.hash = '';
    return u;
  } catch {
    return null;
  }
}

/** Novel links on a search results page: same site, text contains every query word, not a chapter. */
export function pickSearchResults(links, q, pageUrl) {
  const page = new URL(pageUrl);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const link of links) {
    const u = parse(link.href);
    const title = titleLine(link.text);
    if (!u || !title || title.length > 150 || seen.has(u.href)) continue;
    if (!sameSite(u.hostname, page.hostname) || u.search || u.pathname === page.pathname) continue;
    if (isChapterPath(u.pathname) || !words.every((w) => title.toLowerCase().includes(w))) continue;
    seen.add(u.href);
    out.push({ title, url: u.href });
    if (out.length === 10) break;
  }
  return out;
}

// "Chapter 12: …" in the title or path, a title like "12. …" (Royal Road), or a list row that
// starts with its number ("12\nTitle", WebNovel).
const chapterNumber = (title, rest, text) =>
  (title.match(/\bch(?:apter|\.)?\s*(\d+)/i) ??
    rest.match(/(?:^|[^a-z])ch(?:apter)?[-_]?(\d+)/i) ?? // not "watch_967…"
    title.match(/^(\d+)[.:)]\s/) ??
    text?.match(/^\s*(\d+)\s*\n/))?.[1];

// Buttons that link to a chapter without naming it.
const BUTTON = /^(read( now| first)?|start( reading)?|continue( reading)?|begin( reading)?|first chapter|latest chapter)$/i;
// Link texts that aren't the chapter's name: empty, a button, a date ("6 years ago"), a bare "Chapter 12".
const weakTitle = (t) =>
  !t || BUTTON.test(t) || /^\d+\s+\w+\s+ago$|^\d{4}[./-]\d{1,2}[./-]\d{1,2}/i.test(t) || /^chapter\s*\d+$/i.test(t);

/**
 * Chapter links on a novel's page: same site, below the novel's path, in reading order, each with
 * its chapter number `n` (null when the page doesn't say).
 */
export function pickChapterLinks(links, novelUrl) {
  const base = new URL(novelUrl);
  const prefix = `${base.pathname.replace(/\.html?$/i, '').replace(/\/$/, '')}/`;
  const byUrl = new Map();
  for (const link of links) {
    const u = parse(link.href);
    if (!u || !sameSite(u.hostname, base.hostname) || !u.pathname.startsWith(prefix)) continue;
    const rest = u.pathname.slice(prefix.length);
    if (!isChapterPath(rest) && !/\d/.test(rest)) continue; // skips /reviews, /chapters, etc.
    const title = titleLine(link.text);
    const n = chapterNumber(title, rest, link.text);
    const seen = byUrl.get(u.href);
    if (!seen) {
      // Split chapters ("chapter-314-02") sort right after their first part.
      const part = Number(rest.match(/ch(?:apter)?[-_]?\d+[-_.](\d{1,2})\/?$/i)?.[1] ?? 0);
      byUrl.set(u.href, { title, url: u.href, n, part });
      continue;
    }
    // Several links can point at one chapter ("READ NOW", a date, the number): keep its real name.
    if ((weakTitle(seen.title) && !weakTitle(title)) || (!seen.title && title)) seen.title = title;
    seen.n ??= n;
  }
  const out = [...byUrl.values()];
  const numbered = out.filter((c) => c.n).length;
  // Pages often list "latest chapters" first; sort by number when every link has one.
  if (numbered === out.length) out.sort((a, b) => a.n - b.n || a.part - b.part);
  // No numbers anywhere: such pages list every chapter in order, so the position is the number.
  else if (numbered === 0) out.forEach((c, i) => (c.n = i + 1));
  const name = (c) =>
    (!weakTitle(c.title) && c.title) || (c.n ? `Chapter ${c.n}` : c.title || decodeURIComponent(c.url.split('/').filter(Boolean).at(-1)));
  return out.map((c) => ({ title: name(c), url: c.url, n: c.n ? Number(c.n) : null }));
}

/**
 * Add the chapters a list leaves out, up to `last`, when every chapter URL is the same template
 * with its number in it (".../chapter-12"). For lists split across a dropdown the site won't load
 * for the hidden browser (FreeWebNovel answers with a Cloudflare check). Otherwise unchanged.
 */
export function fillChapterGaps(chapters, last) {
  if (!(last > 0) || last > 20000 || !chapters.length || chapters.some((c) => !Number.isInteger(c.n))) return chapters;
  let template = null;
  for (const c of chapters) {
    const m = c.url.match(new RegExp(`^(.*\\D)${c.n}(\\D*)$`));
    const t = m && `${m[1]}\0${m[2]}`;
    if (!t || (template && t !== template)) return chapters;
    template = t;
  }
  const have = new Set(chapters.map((c) => c.n));
  const out = [...chapters];
  for (let n = 1; n <= last; n++) if (!have.has(n)) out.push({ title: `Chapter ${n}`, url: template.replace('\0', n), n });
  return out.sort((a, b) => a.n - b.n);
}

/**
 * The link to a novel's separate chapter-list page: NovelFire "<novel>/chapters", or WebNovel's
 * "/book/<id>/catalog", which uses the novel's numeric id instead of its "<slug>_<id>" path.
 */
export function tocLink(links, novelUrl) {
  const base = new URL(novelUrl);
  const prefix = `${base.pathname.replace(/\.html?$/i, '').replace(/\/$/, '')}/`;
  const id = prefix.match(/[-_](\d{6,})\/$/)?.[1];
  for (const link of links) {
    const u = parse(link.href);
    if (!u || !sameSite(u.hostname, base.hostname)) continue;
    const path = u.pathname.replace(/\/$/, '');
    const last = path.slice(path.lastIndexOf('/') + 1);
    const parent = path.slice(0, path.lastIndexOf('/') + 1);
    if (!/^(chapters?|catalog|toc|contents|chapter-list)$/i.test(last)) continue;
    if (parent === prefix || (id && parent.endsWith(`/${id}/`))) return u.href;
  }
  return null;
}

/**
 * Clean the paragraphs the page sent back: [[{t, i?, b?}, ...], ...]. The page is the site's
 * own (untrusted) page, so only well-formed text pieces survive. Merges pieces with the same
 * style, trims each paragraph and drops empty and watermark ones.
 */
export function tidyParagraphs(paragraphs) {
  const out = [];
  for (const p of Array.isArray(paragraphs) ? paragraphs : []) {
    const runs = [];
    for (const r of Array.isArray(p) ? p : []) {
      if (typeof r?.t !== 'string') continue;
      const i = r.i ? 1 : 0;
      const b = r.b ? 1 : 0;
      const last = runs.at(-1);
      if (last && last.i === i && last.b === b) last.t += r.t;
      else runs.push({ t: r.t, i, b });
    }
    if (!runs.length) continue;
    runs[0].t = runs[0].t.trimStart();
    runs.at(-1).t = runs.at(-1).t.trimEnd();
    const text = runs.map((r) => r.t).join('');
    if (!text || isJunk(text)) continue;
    out.push(runs.filter((r) => r.t).map(({ t, i, b }) => ({ t, ...(i && { i }), ...(b && { b }) })));
  }
  return out;
}

const norm = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * "Shadow Slave - Chapter 2: Slave Caravan - Free Web Novel" -> "Chapter 2: Slave Caravan".
 * Drops the novel's name and a trailing site name (the last part, when it has no digits).
 */
export function chapterTitle(title, novelTitle) {
  const parts = title.split(/\s+[-|–—]\s+/).filter((p) => norm(p) !== norm(novelTitle));
  if (parts.length > 1 && !/\d/.test(parts.at(-1))) parts.pop();
  return parts.join(' - ') || title;
}

/** Drop a first paragraph that only repeats the chapter title. */
export function dropRepeatedTitle(paragraphs, title) {
  const first = paragraphs[0]?.map((r) => r.t).join('') ?? '';
  return first.length < 150 && norm(first) && norm(title).includes(norm(first)) ? paragraphs.slice(1) : paragraphs;
}

/**
 * novelOf, but when the URL holds only a numeric novel id (WebNovel's short /book/<id>/<chapter-id>
 * links), use the page's own link to the novel (/book/<slug>_<id>) so the library key and title
 * match the long form.
 */
export function resolveNovel(chapterUrl, links = []) {
  const found = novelOf(chapterUrl);
  const u = new URL(found.novelUrl);
  const id = u.pathname.split('/').filter(Boolean).at(-1) ?? '';
  if (!/^\d{6,}$/.test(id)) return found;
  const parent = u.pathname.slice(0, u.pathname.lastIndexOf('/') + 1);
  for (const link of links) {
    const l = parse(link.href);
    if (!l || !sameSite(l.hostname, u.hostname) || !l.pathname.startsWith(parent)) continue;
    const rest = l.pathname.slice(parent.length).replace(/\/$/, '');
    if (!rest.includes('/') && rest.endsWith(id) && /[-_]$/.test(rest.slice(0, -id.length))) return novelPage(l.href);
  }
  return found;
}

/**
 * How many chapters come after `url`, following each chapter's Next link with `load(url)`.
 * Stops after `max` (one page load each); returns max + 1 for "more than max".
 */
export async function countNewChapters(url, load, max = 5) {
  let chapter = await load(url);
  let count = 0;
  while (chapter.next && count < max) {
    count++;
    chapter = await load(chapter.next);
  }
  return chapter.next ? max + 1 : count;
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * Reading stats from the chapter log ([{at, novelUrl, novelTitle, chapterUrl}]), with days in
 * the reader's own time zone (`tz` = Date#getTimezoneOffset, e.g. -330 for India).
 * A chapter counts once per day however often it was opened.
 */
export function readingStats(history, now, tz) {
  const day = (at) => new Date(at - tz * 60000).toISOString().slice(0, 10);
  const perDay = new Map(); // day -> Set of chapter urls
  const byNovel = new Map(); // novelUrl -> { novelTitle, chapters: Set }
  for (const e of history) {
    const d = day(e.at);
    if (!perDay.has(d)) perDay.set(d, new Set());
    perDay.get(d).add(e.chapterUrl);
    if (!byNovel.has(e.novelUrl)) byNovel.set(e.novelUrl, { novelTitle: e.novelTitle, chapters: new Set() });
    byNovel.get(e.novelUrl).chapters.add(e.chapterUrl);
  }
  const count = (d) => perDay.get(d)?.size ?? 0;
  const last7 = Array.from({ length: 7 }, (_, i) => day(now - (6 - i) * DAY)).map((d) => ({ day: d, chapters: count(d) }));
  // Days in a row with reading, up to today (or up to yesterday while today is still empty).
  let streak = 0;
  for (let i = perDay.has(day(now)) ? 0 : 1; perDay.has(day(now - i * DAY)); i++) streak++;
  // Time reading this week: the gaps between chapter opens, ignoring breaks over 30 minutes.
  const times = history.map((e) => e.at).filter((at) => at > now - 7 * DAY).sort((a, b) => a - b);
  let ms = 0;
  for (let i = 1; i < times.length; i++) if (times[i] - times[i - 1] < 30 * 60000) ms += times[i] - times[i - 1];
  return {
    today: count(day(now)),
    week: last7.reduce((n, d) => n + d.chapters, 0),
    total: [...byNovel.values()].reduce((n, v) => n + v.chapters.size, 0),
    streak,
    minutesWeek: Math.round(ms / 60000),
    last7,
    topNovels: [...byNovel.values()]
      .map((v) => ({ novelTitle: v.novelTitle, chapters: v.chapters.size }))
      .sort((a, b) => b.chapters - a.chapters)
      .slice(0, 5),
    since: history.length ? Math.min(...history.map((e) => e.at)) : null,
  };
}

/** The reader's private Tailscale address, as reported by a phone that opened it. */
export const isTailscaleUrl = (url) => typeof url === 'string' && /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/i.test(url);

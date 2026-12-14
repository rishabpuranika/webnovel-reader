// Webnovel Reader client. One page; the query string picks the view:
//   /?read=<chapter url>[&at=0.4]   reader      /?novel=<novel url>   chapter list      /   library + search

const $ = (sel, root = document) => root.querySelector(sel);
const view = $('#view');
const enc = encodeURIComponent;
const readHref = (url, at) => `/?read=${enc(url)}${at ? `&at=${at.toFixed(3)}` : ''}`;
const novelHref = (url) => `/?novel=${enc(url)}`;
const chapterPath = (url) => `/api/chapter?url=${enc(url)}`;
const safeHref = (url) => (/^https?:\/\//i.test(url ?? '') ? url : '#');
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
// Offline needs a secure origin (localhost or the Tailscale https address).
const canOffline = 'serviceWorker' in navigator && 'caches' in window;

if (canOffline) navigator.serviceWorker.register('/sw.js').catch(() => {});

// Children for append/replaceChildren, minus the null/false left by `cond && el`.
const kids = (children) => children.flat(Infinity).filter((c) => c != null && c !== false);

/** Build an element. Strings become text nodes, so site text can never become HTML. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids(children));
  return el;
}

function load(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function store(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

async function api(path, opts) {
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    throw Object.assign(new Error("Can't reach the reader on your computer. Chapters you downloaded still open."), { offline: true });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), data);
  return data;
}

let toastTimer;
function toast(text, ms = 3000) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function ago(ts) {
  const min = Math.round((ts - Date.now()) / 60000);
  if (min > -1) return 'just now';
  if (min > -60) return rtf.format(min, 'minute');
  if (min > -1440) return rtf.format(Math.round(min / 60), 'hour');
  return rtf.format(Math.round(min / 1440), 'day');
}

// ---------- display settings (per device) ----------

const DEFAULTS = { theme: 'dark', size: 19, spacing: 1.7, width: 68, font: 'serif', endless: true, ahead: 30 };
const settings = { ...DEFAULTS, ...load('settings', {}) };

function applySettings() {
  const root = document.documentElement;
  root.dataset.theme = settings.theme;
  root.dataset.font = settings.font;
  root.style.setProperty('--size', `${settings.size}px`);
  root.style.setProperty('--spacing', settings.spacing);
  root.style.setProperty('--width', `${settings.width}ch`);
  $('meta[name=theme-color]').content = getComputedStyle(root).getPropertyValue('--bg').trim();
}

const settingsForm = $('#settings form');
for (const el of settingsForm.elements) {
  if (!(el.name in settings)) continue;
  if (el.type === 'checkbox') el.checked = settings[el.name];
  else if (el.type === 'radio') el.checked = el.value === settings[el.name];
  else el.value = settings[el.name];
}
settingsForm.addEventListener('input', () => {
  const f = new FormData(settingsForm);
  Object.assign(settings, {
    theme: f.get('theme'),
    size: Number(f.get('size')),
    spacing: Number(f.get('spacing')),
    width: Number(f.get('width')),
    font: f.get('font'),
    endless: f.has('endless'),
  });
  store('settings', settings);
  applySettings();
});
$('#gear').addEventListener('click', () => {
  $('#settings').showModal();
  renderSitesSettings();
});
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('click', (e) => e.target === dialog && dialog.close()); // tap outside closes
}
applySettings();

// ---------- progress: saved on this device first, then sent to the computer ----------

const pending = load('pending', {}); // novelUrl -> progress not yet confirmed by the server
let sending = false;

function saveProgress(entry) {
  pending[entry.novelUrl] = { ...entry, updatedAt: Date.now() };
  store('pending', pending);
  sendPending();
}

/** Take a novel out of the library on every device, with its progress and offline copy. */
async function removeNovel(novelUrl) {
  await api(`/api/library?novel=${enc(novelUrl)}`, { method: 'DELETE' });
  delete pending[novelUrl];
  store('pending', pending);
  if (canOffline) await removeOffline(novelUrl);
}

/** "+ Add to library" / "✓ In library": one button that stays a button, and undoes itself. */
function libraryToggle(novel, inLibrary) {
  const btn = h('button', { class: 'btn toggle' });
  const set = (on) => {
    btn.setAttribute('aria-pressed', String(on));
    btn.replaceChildren(on ? '✓ In library' : '+ Add to library');
    btn.title = on ? 'In your library. Tap to remove.' : '';
  };
  btn.addEventListener('click', async () => {
    if (btn.getAttribute('aria-pressed') === 'false') {
      saveProgress({ novelUrl: novel.novelUrl, novelTitle: novel.novelTitle });
      set(true);
      return toast('Added to your library');
    }
    if (!confirm(`Remove "${novel.novelTitle}" from your library on all devices? Your reading position is lost.`)) return;
    try {
      await removeNovel(novel.novelUrl);
      set(false);
      toast('Removed from your library');
    } catch (e) {
      toast(e.message);
    }
  });
  set(inLibrary);
  return btn;
}

async function sendPending() {
  if (sending) return;
  sending = true;
  try {
    for (const entry of Object.values(pending)) {
      const body = JSON.stringify(entry);
      // keepalive: the request still completes if this is the last thing before the app closes.
      await api('/api/progress', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true });
      if (pending[entry.novelUrl]?.updatedAt === entry.updatedAt) delete pending[entry.novelUrl];
      store('pending', pending);
    }
  } catch {
    // Offline or the computer is asleep: it stays queued and goes out on the next try.
  } finally {
    sending = false;
  }
}

addEventListener('online', sendPending);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') return sendPending();
  for (const entry of Object.values(pending)) {
    navigator.sendBeacon?.('/api/progress', new Blob([JSON.stringify(entry)], { type: 'application/json' }));
  }
});
sendPending();

/**
 * The library from the computer, with this device's unsent (newer) progress on top.
 * '/api/updates' first checks caught-up novels for new chapters, which takes a while.
 */
async function libraryEntries(path = '/api/library') {
  let entries = [];
  try {
    entries = await api(path);
  } catch (e) {
    toast(e.message);
  }
  const byNovel = new Map(entries.map((e) => [e.novelUrl, e]));
  for (const p of Object.values(pending)) {
    const server = byNovel.get(p.novelUrl);
    if (!server || server.updatedAt < p.updatedAt) byNovel.set(p.novelUrl, { ...server, ...p });
  }
  return [...byNovel.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

// ---------- offline downloads ----------

const offline = load('offline', {}); // novelUrl -> chapter urls saved in the 'chapters' cache
let downloading = false;
let stopRequested = false;

function openDownload(startUrl, novelUrl) {
  const sheet = $('#sheet');
  const close = () => sheet.close();
  const saved = offline[novelUrl]?.length ?? 0;
  if (!canOffline) {
    sheet.replaceChildren(
      h('h2', {}, 'Offline needs https'),
      h('p', { class: 'muted' }, 'Open the reader through its Tailscale https:// address (see README), then download.'),
      h('button', { class: 'btn wide', onclick: close }, 'OK'),
    );
    return sheet.showModal();
  }
  if (downloading) {
    sheet.replaceChildren(
      h('h2', {}, 'Downloading…'),
      h('p', { class: 'muted' }, 'Chapters saved so far stay on this device.'),
      h('button', { class: 'btn wide danger', onclick: () => ((stopRequested = true), close()) }, 'Stop download'),
      h('button', { class: 'btn wide', onclick: close }, 'Keep going'),
    );
    return sheet.showModal();
  }
  const start = (n) => () => {
    close();
    runDownload(startUrl, novelUrl, n);
  };
  sheet.replaceChildren(
    ...kids([
      h('h2', {}, 'Download for offline'),
      h('p', { class: 'muted' }, 'Starting from the current chapter.', saved > 0 ? ` ${saved} chapters saved on this device.` : ''),
      h('div', { class: 'grid' }, [10, 25, 50, 100].map((n) => h('button', { class: 'btn', onclick: start(n) }, `Next ${n}`))),
      h('button', { class: 'btn wide', onclick: start(Infinity) }, 'All remaining chapters'),
      saved > 0 &&
        h('button', { class: 'btn wide danger', onclick: async () => (await removeOffline(novelUrl), close(), toast('Offline copy removed'), route()) }, 'Remove offline copy'),
      h('button', { class: 'btn wide quiet', onclick: close }, 'Cancel'),
    ]),
  );
  sheet.showModal();
}

/** Save `count` chapters (Infinity: until the latest) from `url` on, following Next links. */
async function runDownload(url, novelUrl, count) {
  if (downloading) return toast('A download is already running');
  downloading = true;
  stopRequested = false;
  const cache = await caches.open('chapters');
  const saved = new Set(offline[novelUrl] ?? []);
  const seen = new Set(); // a site whose Next links loop back must not download forever
  const of = count === Infinity ? '' : ` of ${count}`;
  const lock = await navigator.wakeLock?.request('screen').catch(() => null); // phone must stay awake meanwhile
  let done = 0;
  try {
    while (url && done < count && !stopRequested && !seen.has(url)) {
      seen.add(url);
      toast(`Downloading ${done + 1}${of}… keep this page open (⬇ to stop)`, 0);
      const res = await fetch(chapterPath(url));
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
      const chapter = await res.clone().json();
      await cache.put(chapterPath(url), res.clone());
      saved.add(url);
      if (chapter.url !== url) {
        await cache.put(chapterPath(chapter.url), res); // the library stores the final (redirected) URL
        saved.add(chapter.url);
      }
      offline[novelUrl] = [...saved];
      store('offline', offline);
      done++;
      url = chapter.next;
    }
    if (stopRequested) toast(`Stopped. ${done} chapters saved for offline reading.`);
    else if (done < count) toast(`Saved ${done} chapters. That's everything up to the latest chapter.`);
    else toast(`Saved ${done} chapters for offline reading`);
  } catch (e) {
    toast(`Stopped after ${done}${of}: ${e.message}`, 6000);
  } finally {
    downloading = false;
    lock?.release().catch(() => {});
  }
}

async function removeOffline(novelUrl) {
  const cache = await caches.open('chapters');
  await Promise.all((offline[novelUrl] ?? []).map((u) => cache.delete(chapterPath(u))));
  delete offline[novelUrl];
  store('offline', offline);
}

// ---------- keep chapters downloaded ahead ----------
// Whenever the computer answers, save the next `settings.ahead` chapters after your place in each
// library novel on this device, so reading doesn't run out while the computer is off. Quiet: no
// toasts while it runs, and a site that's down is simply tried again next time.

const AHEAD_EVERY = 20 * 60 * 1000; // at most this often, unless forced
let aheadRunning = false;

async function keepAhead(force = false) {
  const n = settings.ahead;
  if (!canOffline || !n || aheadRunning || downloading || !navigator.onLine) return;
  if (!force && Date.now() - load('aheadAt', 0) < AHEAD_EVERY) return;
  aheadRunning = true;
  let added = 0;
  try {
    const entries = await api('/api/library'); // throws when the computer is off: try again later
    store('aheadAt', Date.now());
    const cache = await caches.open('chapters');
    for (const entry of entries) {
      if (downloading) break; // a download you started takes over
      if (entry.chapterUrl) added += await fillAhead(cache, entry, n).catch(() => 0);
    }
  } catch {
  } finally {
    aheadRunning = false;
  }
  if (added) toast(`Saved ${added} new chapter${added === 1 ? '' : 's'} for offline reading`);
}

/** Make sure the chapter you're on and the `n` after it are saved. Returns how many were new. */
async function fillAhead(cache, entry, n) {
  const saved = new Set(offline[entry.novelUrl] ?? []);
  const seen = new Set(); // Next links that loop back must not run forever
  let added = 0;
  let url = entry.chapterUrl;
  for (let i = 0; url && i <= n && !seen.has(url) && !downloading; i++) {
    seen.add(url);
    let chapter = await (await cache.match(chapterPath(url)))?.json().catch(() => null);
    // Not saved yet, or saved as the latest chapter (no Next then): ask the computer.
    if (!chapter?.next) {
      const res = await fetch(chapterPath(url));
      if (!res.ok) break;
      const fresh = await res.clone().json();
      if (!chapter || fresh.next) {
        await cache.put(chapterPath(url), res.clone());
        if (fresh.url !== url) await cache.put(chapterPath(fresh.url), res); // the library stores the final URL
        if (!chapter) added++;
      }
      chapter = fresh;
    }
    saved.add(url);
    if (chapter.url) saved.add(chapter.url);
    offline[entry.novelUrl] = [...saved];
    store('offline', offline);
    url = chapter.next;
  }
  return added;
}

// Start a few seconds after opening the app, so the page you opened loads first.
setTimeout(keepAhead, 5000);
addEventListener('online', () => setTimeout(keepAhead, 5000));
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && setTimeout(keepAhead, 5000));

// ---------- router ----------

let cleanup = () => {};
let routeId = 0;

function route() {
  cleanup();
  cleanup = () => {};
  const id = ++routeId;
  const live = () => id === routeId; // false once the user has moved on to another view
  document.body.classList.remove('bar-hidden');
  $('#progress div').style.width = '0';
  const p = new URLSearchParams(location.search);
  // Android "Share → Reader" sends the page link as shared_url or inside shared_text.
  const shared = p.get('shared_url') || (p.get('shared_text') ?? '').match(/https?:\/\/\S+/)?.[0];
  if (shared) return navigate(readHref(shared), true);
  if (p.has('read')) return showReader(p.get('read'), Number(p.get('at')) || 0, live);
  if (p.has('novel')) return showNovel(p.get('novel'), live);
  const page = { new: showNew, downloads: showDownloads, history: showHistory, stats: showStats, sites: showSites, help: showHelp }[p.get('view')];
  if (page) return page(live);
  showHome(live);
}

function navigate(href, replace = false) {
  history[replace ? 'replaceState' : 'pushState'](null, '', href);
  route();
}

addEventListener('popstate', route);
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[href^="/"]');
  if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || a.target) return;
  e.preventDefault();
  navigate(a.getAttribute('href'));
});

function setView(name, title) {
  document.body.dataset.view = name;
  $('#bar-title').textContent = title;
  document.title = title ? `${title} · Reader` : 'Reader';
  scrollTo(0, 0);
}

function showError(e, url, retry) {
  view.replaceChildren(
    h(
      'div',
      { class: 'page error' },
      h('p', {}, e.message),
      e.blocked &&
        h(
          'p',
          { class: 'muted' },
          'This site asked for a human check. On the computer running the reader, run ',
          h('code', {}, `npm run login -- ${e.site}`),
          ', pass the check in the Chrome window, press Enter in the terminal, then try again.',
        ),
      h(
        'div',
        { class: 'actions' },
        h('button', { class: 'btn primary', onclick: retry }, 'Try again'),
        url && h('a', { class: 'btn', href: safeHref(url), target: '_blank', rel: 'noopener noreferrer' }, 'Open original'),
      ),
    ),
  );
}

// ---------- home: search + library ----------

let sources = null;

function showHome(live) {
  setView('home', 'Library');
  const input = h('input', {
    type: 'search',
    'aria-label': 'Search',
    placeholder: 'Search novels, filter your library, or paste a link',
    autocomplete: 'off',
    enterkeyhint: 'search',
  });
  const results = h('div', { class: 'results' });
  const list = h('ul', { class: 'library' }, h('li', { class: 'muted' }, 'Loading…'));
  const form = h(
    'form',
    {
      class: 'search',
      onsubmit: (e) => {
        e.preventDefault();
        const q = input.value.trim();
        if (/^https?:\/\//i.test(q)) return navigate(readHref(q));
        if (q) searchSources(q, results);
      },
    },
    input,
    h('button', { class: 'btn primary' }, 'Search'),
  );
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    for (const li of list.children) li.hidden = !!q && !(li.dataset.title ?? '').includes(q);
  });
  view.replaceChildren(h('div', { class: 'page' }, form, results, h('h2', {}, 'Continue reading'), list, bookmarklet()));

  const render = (entries) => {
    if (!live()) return;
    if (!entries.length) {
      return list.replaceChildren(h('li', { class: 'muted' }, 'Nothing here yet. Search for a novel or paste a chapter link above.'));
    }
    list.replaceChildren(...entries.map(libraryItem));
    input.dispatchEvent(new Event('input')); // keep any filter typed meanwhile
  };
  libraryEntries()
    .then(render)
    .then(() => libraryEntries('/api/updates'))
    .then(render);
}

function libraryItem(entry) {
  const saved = offline[entry.novelUrl]?.length;
  const fresh = entry.caughtUp && entry.newChapters; // 6 means "more than 5" (server's countNewChapters)
  const continueHref = entry.chapterUrl ? readHref(entry.chapterUrl, entry.scroll) : novelHref(entry.novelUrl);
  const li = h(
    'li',
    { class: 'card', 'data-title': (entry.novelTitle ?? '').toLowerCase() },
    h('a', { class: 'title', href: continueHref }, entry.novelTitle, fresh > 0 && h('span', { class: 'badge' }, `${fresh > 5 ? '5+' : fresh} new`)),
    h(
      'div',
      { class: 'muted small' },
      entry.chapterTitle ?? 'Not started',
      ' · ',
      ago(entry.updatedAt),
      saved ? ` · ${saved} offline` : '',
    ),
    h(
      'div',
      { class: 'actions' },
      h('a', { class: 'btn primary', href: continueHref }, entry.chapterUrl ? 'Continue' : 'Start'),
      h('a', { class: 'btn', href: novelHref(entry.novelUrl) }, 'Chapters'),
      entry.chapterUrl && h('button', { class: 'btn', onclick: () => openDownload(entry.chapterUrl, entry.novelUrl) }, 'Download'),
      h(
        'button',
        {
          class: 'btn quiet',
          'aria-label': `Remove ${entry.novelTitle}`,
          onclick: async () => {
            if (!confirm(`Remove "${entry.novelTitle}" from your library on all devices?`)) return;
            try {
              await removeNovel(entry.novelUrl);
              li.remove();
            } catch (e) {
              toast(e.message);
            }
          },
        },
        'Remove',
      ),
    ),
  );
  return li;
}

async function searchSources(q, box) {
  try {
    sources ??= await api('/api/sources');
  } catch (e) {
    return box.replaceChildren(h('p', { class: 'muted' }, e.message));
  }
  box.replaceChildren(
    ...sources.map(({ name }) => {
      const status = h('span', { class: 'muted small' }, 'searching…');
      const ul = h('ul', { class: 'hits' });
      api(`/api/search?q=${enc(q)}&source=${enc(name)}`)
        .then((hits) => {
          status.textContent = hits.length ? '' : 'no results';
          ul.append(...hits.map((r) => h('li', {}, h('a', { href: novelHref(r.url) }, r.title))));
        })
        .catch((e) => {
          status.textContent = e.blocked ? 'needs a human check' : 'unavailable';
          status.title = e.message;
        });
      return h('section', { class: 'source' }, h('h3', {}, name, ' ', status), ul);
    }),
  );
}

function bookmarklet() {
  const code = `javascript:location.href='${location.origin}/?read='+encodeURIComponent(location.href)`;
  return h(
    'p',
    { class: 'hint muted small' },
    'Laptop: drag ',
    h('a', { href: code, class: 'bookmarklet', onclick: (e) => (e.preventDefault(), toast('Drag it to your bookmarks bar')) }, 'Read in Reader'),
    ' to the bookmarks bar and click it on any chapter page. Phone: Share → Reader.',
  );
}

// ---------- novel page: chapter list ----------

async function showNovel(url, live) {
  setView('novel', 'Chapters');
  view.replaceChildren(h('p', { class: 'page muted' }, 'Loading chapters…'));
  let data, entries;
  try {
    [data, entries] = await Promise.all([api(`/api/novel?url=${enc(url)}`), libraryEntries()]);
  } catch (e) {
    if (live()) showError(e, url, () => showNovel(url, live));
    return;
  }
  if (!live()) return;
  setView('novel', data.novelTitle);
  const entry = entries.find((e) => e.novelUrl === data.novelUrl);
  const first = data.chapters[0];
  const rows = data.chapters.map((c) => {
    const here = c.url === entry?.chapterUrl;
    const li = h(
      'li',
      { class: here ? 'current' : null },
      h('a', { href: readHref(c.url, here ? entry.scroll : 0) }, h('span', { class: 'num' }, c.n ?? ''), h('span', {}, c.title)),
    );
    li.chapter = c;
    return li;
  });
  const list = h('ol', { class: 'toc' }, rows);

  // Sites often list only some chapters. When their links look like ".../chapter-40", any
  // chapter number can still be opened by putting it into that link.
  const sample = data.chapters.find((c) => c.n && new RegExp(`chapter[-_]?${c.n}(\\.html?)?/?$`, 'i').test(c.url));
  const urlFor = (n) => sample?.url.replace(new RegExp(`(chapter[-_]?)${sample.n}((\\.html?)?/?)$`, 'i'), `$1${n}$2`);
  const find = h('input', {
    type: 'search',
    placeholder: 'Find a chapter: number or title',
    'aria-label': 'Find a chapter by number or title',
    autocomplete: 'off',
    enterkeyhint: 'go',
  });
  const hint = h('p', { class: 'muted small', hidden: true });
  const lookup = () => {
    const q = find.value.trim().toLowerCase();
    const num = /^\d+$/.test(q) ? Number(q) : null;
    const exact = num !== null ? rows.find((li) => li.chapter.n === num) : null;
    return { q, num, exact, guess: num !== null && !exact ? urlFor(num) : null };
  };
  find.addEventListener('input', () => {
    const { q, num, guess } = lookup();
    let shown = 0;
    for (const li of rows) {
      const c = li.chapter;
      li.hidden = !!q && !(num !== null ? String(c.n ?? '').startsWith(q) : c.title.toLowerCase().includes(q));
      if (!li.hidden) shown++;
    }
    if (guess) hint.replaceChildren(`Chapter ${num} isn't in this list. `, h('a', { href: readHref(guess) }, `Open chapter ${num} →`));
    else hint.replaceChildren(q && !shown ? 'No chapter matches.' : '');
    hint.hidden = !hint.textContent;
  });
  const findForm = h(
    'form',
    {
      class: 'search toc-find',
      onsubmit: (e) => {
        e.preventDefault();
        const { exact, guess } = lookup();
        const target = exact?.chapter.url ?? guess ?? rows.find((li) => !li.hidden)?.chapter.url;
        if (target) navigate(readHref(target));
      },
    },
    find,
  );
  view.replaceChildren(
    h(
      'div',
      { class: 'page' },
      h('h1', {}, data.novelTitle),
      h(
        'div',
        { class: 'actions' },
        entry?.chapterUrl && h('a', { class: 'btn primary', href: readHref(entry.chapterUrl, entry.scroll) }, 'Continue'),
        first && h('a', { class: `btn ${entry?.chapterUrl ? '' : 'primary'}`, href: readHref(first.url) }, 'Start from first'),
        libraryToggle(data, !!entry),
        h('a', { class: 'btn quiet', href: safeHref(url), target: '_blank', rel: 'noopener noreferrer' }, 'Open original'),
      ),
      data.chapters.length
        ? [findForm, hint, list]
        : h('p', { class: 'muted' }, 'No chapter list found on this page. Use "Open original" to find chapter 1, then paste its link.'),
    ),
  );
  list.querySelector('.current')?.scrollIntoView({ block: 'center' });
}

// ---------- menu (☰) and its pages ----------

const menu = $('#menu');
$('#menu-btn').addEventListener('click', async () => {
  const here = location.pathname + location.search;
  for (const a of menu.querySelectorAll('nav a:not(#menu-continue)')) a.toggleAttribute('aria-current', a.getAttribute('href') === here);
  menu.showModal();
  const last = (await libraryEntries()).find((e) => e.chapterUrl);
  const item = $('#menu-continue');
  item.hidden = !last;
  if (last) {
    item.setAttribute('href', readHref(last.chapterUrl, last.scroll));
    item.lastElementChild.textContent = `${last.novelTitle} · ${last.chapterTitle ?? ''}`;
  }
});
menu.addEventListener('click', (e) => e.target.closest('a') && menu.close());

// When this is the phone's Tailscale address, tell the server so the laptop's Help page can show it.
if (/\.ts\.net$/i.test(location.hostname)) {
  fetch('/api/phone', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phoneUrl: location.origin }) }).catch(() => {});
}

const pageView = (...children) => h('div', { class: 'page' }, ...children);
const loading = (title) => view.replaceChildren(pageView(h('h1', {}, title), h('p', { class: 'muted' }, 'Loading…')));

async function showNew(live) {
  setView('new', 'New chapters');
  const list = h('ul', { class: 'library' }, h('li', { class: 'muted' }, 'Checking your novels for new chapters…'));
  view.replaceChildren(pageView(h('h1', {}, 'New chapters'), list));
  const fresh = (await libraryEntries('/api/updates')).filter((e) => e.caughtUp && e.newChapters > 0);
  if (!live()) return;
  list.replaceChildren(
    ...(fresh.length
      ? fresh.map(libraryItem)
      : [h('li', { class: 'muted' }, 'No new chapters right now. Once you reach the latest chapter of a novel, it shows up here when more come out.')]),
  );
}

const mb = (bytes) => `${(bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0)} MB`;

async function showDownloads(live) {
  setView('downloads', 'Downloads');
  if (!canOffline) {
    return view.replaceChildren(
      pageView(h('h1', {}, 'Downloads'), h('p', { class: 'muted' }, "Offline downloads need the reader's https:// Tailscale address. See Open on phone & help.")),
    );
  }
  loading('Downloads');
  const [entries, used] = await Promise.all([libraryEntries(), navigator.storage?.estimate?.().then((e) => e.usage).catch(() => null)]);
  if (!live()) return;
  const byNovel = new Map(entries.map((e) => [e.novelUrl, e]));
  const saved = Object.entries(offline).filter(([, urls]) => urls.length);
  const rows = saved.map(([novelUrl, urls]) => {
    const e = byNovel.get(novelUrl);
    return h(
      'li',
      { class: 'card' },
      h('div', { class: 'title' }, e?.novelTitle ?? novelUrl),
      h('div', { class: 'muted small' }, `${urls.length} chapters saved on this device`),
      h(
        'div',
        { class: 'actions' },
        e?.chapterUrl && h('a', { class: 'btn primary', href: readHref(e.chapterUrl, e.scroll) }, 'Continue'),
        e?.chapterUrl && h('button', { class: 'btn', onclick: () => openDownload(e.chapterUrl, novelUrl) }, 'Download more'),
        h('button', { class: 'btn quiet', onclick: async () => (await removeOffline(novelUrl), toast('Offline copy removed'), route()) }, 'Remove'),
      ),
    );
  });
  const ahead = h(
    'select',
    {
      'aria-label': 'Chapters to keep downloaded ahead',
      onchange: () => {
        settings.ahead = Number(ahead.value);
        store('settings', settings);
        if (settings.ahead) {
          toast(`Downloading the next ${settings.ahead} chapters of each novel in the background`);
          keepAhead(true);
        }
      },
    },
    [0, 10, 30, 50, 100].map((n) => h('option', { value: n, selected: n === settings.ahead }, n ? `Next ${n} chapters` : 'Off')),
  );
  view.replaceChildren(
    pageView(
      h('h1', {}, 'Downloads'),
      h('label', { class: 'row' }, 'Keep downloaded ahead', ahead),
      h(
        'p',
        { class: 'muted small' },
        'Whenever this device can reach the computer, it saves the chapters after your place in every library novel, so you can keep reading while the computer is off.',
      ),
      rows.length > 0 && used > 0 && h('p', { class: 'muted small' }, `The reader uses ${mb(used)} on this device.`),
      h('ul', { class: 'library' }, rows.length ? rows : h('li', { class: 'muted' }, 'Nothing saved yet. In the reader, tap ⬇ to save chapters for reading without signal.')),
    ),
  );
}

function dayLabel(at) {
  const days = Math.round((new Date(new Date().toDateString()) - new Date(new Date(at).toDateString())) / 86400000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return new Date(at).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

async function showHistory(live) {
  setView('history', 'History');
  loading('History');
  let items;
  try {
    items = await api('/api/history');
  } catch (e) {
    if (live()) showError(e, null, route);
    return;
  }
  if (!live()) return;
  const groups = [];
  for (const it of items) {
    const label = dayLabel(it.at);
    if (groups.at(-1)?.label !== label) groups.push({ label, items: [] });
    groups.at(-1).items.push(it);
  }
  const time = (at) => new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  view.replaceChildren(
    pageView(
      h('h1', {}, 'History'),
      items.length
        ? groups.map((g) => [
            h('h2', {}, g.label),
            h(
              'ul',
              { class: 'hits' },
              g.items.map((it) =>
                h('li', {}, h('a', { href: readHref(it.chapterUrl) }, it.chapterTitle ?? 'Chapter', h('span', { class: 'muted small' }, ` · ${it.novelTitle} · ${time(it.at)}`))),
              ),
            ),
          ])
        : h('p', { class: 'muted' }, 'Chapters you open show up here, from every device.'),
    ),
  );
}

const minutes = (m) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`);

async function showStats(live) {
  setView('stats', 'Reading stats');
  loading('Reading stats');
  let s;
  try {
    s = await api(`/api/stats?tz=${new Date().getTimezoneOffset()}`);
  } catch (e) {
    if (live()) showError(e, null, route);
    return;
  }
  if (!live()) return;
  const tile = (label, value) => h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, label), h('div', { class: 'tile-value' }, value));
  const weekday = (d) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short' });
  const max = Math.max(1, ...s.last7.map((d) => d.chapters));
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const chart = h(
    'div',
    { class: 'bars', role: 'img', 'aria-label': `Chapters read, last 7 days: ${s.last7.map((d) => `${weekday(d.day)} ${d.chapters}`).join(', ')}` },
    s.last7.map((d) =>
      h(
        'div',
        { class: 'bar-col', title: `${weekday(d.day)} ${d.day}: ${plural(d.chapters, 'chapter')}` },
        h('span', { class: 'bar-value' }, String(d.chapters)),
        h('div', { class: 'bar', style: `height: calc((100% - 22px) * ${d.chapters / max})` }),
      ),
    ),
  );
  view.replaceChildren(
    pageView(
      h('h1', {}, 'Reading stats'),
      h(
        'div',
        { class: 'tiles' },
        tile('Today', plural(s.today, 'chapter')),
        tile('This week', plural(s.week, 'chapter')),
        tile('Streak', plural(s.streak, 'day')),
        tile('Time this week', `about ${minutes(s.minutesWeek)}`),
        tile('All chapters read', String(s.total)),
      ),
      h('h2', {}, 'Chapters per day'),
      chart,
      h('div', { class: 'bar-days', 'aria-hidden': 'true' }, s.last7.map((d, i) => h('span', { class: i === 6 ? 'today' : null }, i === 6 ? 'Today' : weekday(d.day)))),
      s.topNovels.length > 0 && [
        h('h2', {}, 'Most read'),
        h('ul', { class: 'hits' }, s.topNovels.map((n) => h('li', {}, h('span', {}, n.novelTitle, h('span', { class: 'muted small' }, ` · ${plural(n.chapters, 'chapter')}`))))),
      ],
      h('p', { class: 'muted small' }, s.since ? `Counting since ${new Date(s.since).toLocaleDateString()}, on every device.` : 'Starts counting from the next chapter you open.'),
    ),
  );
}

const SITE_STATE = { ok: 'Working', check: 'Wants a human check', down: 'Not loading' };

async function showSites(live, fresh = false) {
  setView('sites', 'Site status');
  view.replaceChildren(pageView(h('h1', {}, 'Site status'), h('p', { class: 'muted' }, 'Opening each site… this takes a few seconds.')));
  let r;
  try {
    r = await api(`/api/status${fresh ? '?fresh=1' : ''}`);
  } catch (e) {
    if (live()) showError(e, null, route);
    return;
  }
  if (!live()) return;
  view.replaceChildren(
    pageView(
      h('h1', {}, 'Site status'),
      h(
        'ul',
        { class: 'status-list' },
        r.sites.map((site) =>
          h(
            'li',
            { class: `status ${site.state}` },
            h('span', { class: 'dot', 'aria-hidden': 'true' }),
            h(
              'div',
              {},
              h('strong', {}, site.name),
              ` · ${SITE_STATE[site.state]}`,
              site.ms > 0 && h('span', { class: 'muted small' }, ` · ${(site.ms / 1000).toFixed(1)} s`),
              site.state === 'check' &&
                h('div', { class: 'muted small' }, 'On the computer running the reader: ', h('code', {}, `npm run login -- ${site.url}`)),
              site.state === 'down' && h('div', { class: 'muted small', title: site.message }, 'The site may be down, or blocking the reader.'),
              site.custom && h('div', { class: 'muted small' }, 'Added by you · searched with the others'),
            ),
            site.custom &&
              h(
                'button',
                {
                  class: 'btn quiet',
                  'aria-label': `Remove ${site.name}`,
                  onclick: async () => {
                    if (!confirm(`Stop searching ${site.name}? Novels from it stay in your library.`)) return;
                    try {
                      await api(`/api/sites?name=${enc(site.name)}`, { method: 'DELETE' });
                      sources = null;
                      toast(`${site.name} removed`);
                      showSites(live);
                    } catch (e) {
                      toast(e.message);
                    }
                  },
                },
                'Remove',
              ),
          ),
        ),
      ),
      h('p', { class: 'muted small checked' }, `Checked ${ago(r.checkedAt)}. `, h('button', { class: 'btn quiet', onclick: () => showSites(live, true) }, 'Check again')),
      siteAdder(() => showSites(live, true)),
    ),
  );
}

/**
 * "Add a site": its address, or the address of its results page for the word "test". No <form>,
 * so it also fits inside the settings dialog's form; Enter in a box adds.
 */
function siteAdder(onAdded) {
  const url = h('input', { type: 'url', placeholder: 'https://… site or search results link', autocomplete: 'off', 'aria-label': 'Site address' });
  const name = h('input', { type: 'text', maxlength: 40, placeholder: 'Name (optional)', autocomplete: 'off', 'aria-label': 'Site name' });
  const hint = h('p', { class: 'muted small', hidden: true });
  const add = async () => {
    if (!url.value.trim()) return url.focus();
    button.disabled = true;
    hint.hidden = false;
    hint.textContent = 'Looking for the site’s search… this can take a few seconds.';
    try {
      const site = await api('/api/sites', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: url.value.trim(), name: name.value }),
      });
      sources = null;
      url.value = name.value = '';
      hint.hidden = true;
      toast(`${site.name} added: it's searched with the others now`);
      onAdded(site);
    } catch (err) {
      hint.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  };
  const button = h('button', { type: 'button', class: 'btn primary', onclick: add }, 'Add site');
  for (const box of [url, name]) box.addEventListener('keydown', (e) => e.key === 'Enter' && (e.preventDefault(), add()));
  return h(
    'div',
    { class: 'add-site' },
    h('h2', {}, 'Add a site'),
    h(
      'p',
      { class: 'muted small' },
      'Paste the site’s address. If its search box can’t be found, search the site for the word ',
      h('code', {}, 'test'),
      ' and paste the address of the results page instead.',
    ),
    url,
    name,
    button,
    hint,
  );
}

/** Settings → Sites: every searched site, Remove on the ones you added, and "Add a site". */
async function renderSitesSettings() {
  const box = $('#sites-settings');
  box.replaceChildren(h('h2', {}, 'Sites to search'), h('p', { class: 'muted small' }, 'Loading…'));
  let list;
  try {
    list = sources = await api('/api/sources');
  } catch (e) {
    return box.replaceChildren(h('h2', {}, 'Sites to search'), h('p', { class: 'muted small' }, e.message));
  }
  const remove = (site) => async () => {
    if (!confirm(`Stop searching ${site.name}? Novels from it stay in your library.`)) return;
    try {
      await api(`/api/sites?name=${enc(site.name)}`, { method: 'DELETE' });
      sources = null;
      toast(`${site.name} removed`);
      renderSitesSettings();
    } catch (e) {
      toast(e.message);
    }
  };
  box.replaceChildren(
    h('h2', {}, 'Sites to search'),
    h(
      'ul',
      { class: 'site-list' },
      list.map((site) =>
        h(
          'li',
          {},
          h('span', {}, site.name, site.custom ? h('span', { class: 'muted small' }, ' · added by you') : h('span', { class: 'muted small' }, ' · built in')),
          site.custom && h('button', { type: 'button', class: 'btn quiet', 'aria-label': `Remove ${site.name}`, onclick: remove(site) }, 'Remove'),
        ),
      ),
    ),
    siteAdder(renderSitesSettings),
  );
}

async function showHelp(live) {
  setView('help', 'Open on phone & help');
  const onPhoneAddress = /\.ts\.net$/i.test(location.hostname);
  const phoneUrl = onPhoneAddress ? location.origin : (await api('/api/phone').catch(() => ({}))).phoneUrl;
  if (!live()) return;
  view.replaceChildren(
    pageView(
      h('h1', {}, 'Open on your phone'),
      phoneUrl
        ? [
            h('p', {}, onPhoneAddress ? 'This is the reader\'s address. It works on any device signed in to your Tailscale.' : "Scan this with the phone's camera, with Tailscale connected on the phone."),
            !onPhoneAddress && h('img', { class: 'qr', src: '/api/phone-qr.svg', alt: `QR code for ${phoneUrl}`, width: 220, height: 220 }),
            h(
              'p',
              { class: 'phone-url' },
              h('a', { href: phoneUrl }, phoneUrl),
              h('button', { class: 'btn quiet', onclick: () => navigator.clipboard?.writeText(phoneUrl).then(() => toast('Address copied')) }, 'Copy'),
            ),
          ]
        : h(
            'p',
            { class: 'muted' },
            'No phone address yet. On the computer running the reader, with Tailscale connected, double-click start-mac.command (Mac) or run ',
            h('code', {}, 'tailscale serve --bg 4100'),
            '. Then open the address it prints on the phone once, and it shows up here too.',
          ),
      h('h2', {}, 'Install it as an app'),
      h('p', {}, 'On the phone, open the address in Chrome, then tap ⋮ → Install app (or Add to Home screen). It opens full screen, and offline downloads work.'),
      h('h2', {}, 'Send a chapter here'),
      h('p', {}, 'Phone: on any novel site in Chrome, tap Share → Reader. Laptop: drag the "Read in Reader" link from the Library page to the bookmarks bar.'),
      h('h2', {}, 'While reading'),
      h(
        'ul',
        { class: 'help-list' },
        h('li', {}, 'Swipe left or right, or press ← →, to change chapter.'),
        h('li', {}, 'Aa: theme, text size, spacing, width, font and endless scroll.'),
        h('li', {}, '⬇: save chapters for reading without signal.'),
        h('li', {}, 'Chapters: the full list, with search by chapter number.'),
      ),
      h('h2', {}, 'A site wants a login or a human check'),
      h('p', {}, 'On the computer running the reader, run ', h('code', {}, 'npm run login -- <site address>'), ', log in or pass the check in the window that opens, then press Enter. With Docker, see the README.'),
    ),
  );
}

// ---------- reader ----------

function renderChapter(ch) {
  const run = (r) => (r.i && r.b ? h('strong', {}, h('em', {}, r.t)) : r.i ? h('em', {}, r.t) : r.b ? h('strong', {}, r.t) : r.t);
  const section = h(
    'section',
    { class: 'chapter' },
    h('h1', {}, ch.title),
    ch.paragraphs.map((p) => h('p', {}, p.map(run))),
    h(
      'nav',
      { class: 'chapter-nav', 'aria-label': 'Chapter navigation' },
      ch.prev ? h('a', { class: 'btn', href: readHref(ch.prev) }, '← Prev') : h('span'),
      h('a', { class: 'btn quiet', href: novelHref(ch.novelUrl) }, 'Chapters'),
      ch.next ? h('a', { class: 'btn', href: readHref(ch.next) }, 'Next →') : h('span', { class: 'muted small' }, 'Latest chapter'),
    ),
  );
  section.chapter = ch;
  return section;
}

async function showReader(url, at, live) {
  setView('reader', '');
  const article = h('article', { class: 'reader' });
  const status = h('p', { class: 'reader-status muted' }, 'Loading…');
  const sentinel = h('div', { class: 'sentinel' });
  view.replaceChildren(article, status, sentinel);

  let first;
  try {
    first = await api(chapterPath(url));
  } catch (e) {
    if (live()) showError(e, url, () => route());
    return;
  }
  if (!live()) return;
  status.textContent = '';

  const sections = [];
  let current = null;
  let loading = false;
  const append = (ch) => {
    const s = renderChapter(ch);
    sections.push(s);
    article.append(s);
  };
  append(first);
  $('#dl').onclick = () => openDownload((current ?? sections[0]).chapter.url, first.novelUrl);

  const scrollRange = (s) => Math.max(s.offsetHeight - innerHeight, 1);
  if (at) scrollTo(0, sections[0].offsetTop + at * scrollRange(sections[0]));

  // Endless scroll: append the next chapter when the reader gets near the end.
  async function loadNext() {
    const last = sections.at(-1).chapter;
    if (!settings.endless || loading || !last.next) return;
    loading = true;
    status.textContent = 'Loading next chapter…';
    try {
      const ch = await api(chapterPath(last.next));
      if (!live()) return;
      append(ch);
      status.textContent = '';
      observer.unobserve(sentinel); // re-check: a short chapter may leave the end in view
      observer.observe(sentinel);
    } catch (e) {
      status.replaceChildren(e.message, ' ', h('button', { class: 'btn', onclick: () => loadNext() }, 'Retry'));
    } finally {
      loading = false;
    }
  }
  const observer = new IntersectionObserver((es) => es[0].isIntersecting && loadNext(), { rootMargin: '0px 0px 1500px 0px' });
  observer.observe(sentinel);

  // Track which chapter is on screen: address bar, title, progress bar and saved progress follow it.
  let saveTimer;
  let flushSave = null; // the debounced save, so leaving the chapter never loses the last position
  let lastY = scrollY;
  let frame = 0;
  function onScroll() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const line = innerHeight * 0.3;
      const s = sections.find((x) => x.getBoundingClientRect().bottom > line) ?? sections.at(-1);
      const frac = clamp((scrollY - s.offsetTop) / scrollRange(s), 0, 1);
      $('#progress div').style.width = `${frac * 100}%`;
      if (s !== current) {
        current = s;
        const ch = s.chapter;
        history.replaceState(null, '', readHref(ch.url));
        $('#bar-title').textContent = ch.title;
        document.title = `${ch.title} · ${ch.novelTitle}`;
      }
      if (Math.abs(scrollY - lastY) > 12) {
        document.body.classList.toggle('bar-hidden', scrollY > lastY && scrollY > 120);
        lastY = scrollY;
      }
      clearTimeout(saveTimer);
      flushSave = () => {
        flushSave = null;
        save(s, frac);
      };
      saveTimer = setTimeout(flushSave, 1000);
    });
  }
  const save = (s, frac) =>
    saveProgress({
      novelUrl: s.chapter.novelUrl,
      novelTitle: s.chapter.novelTitle,
      chapterUrl: s.chapter.url,
      chapterTitle: s.chapter.title,
      scroll: Math.round(frac * 1000) / 1000,
      caughtUp: !s.chapter.next, // the library then checks this novel for new chapters
    });
  onScroll();

  const goNext = () => {
    const i = sections.indexOf(current);
    if (sections[i + 1]) return sections[i + 1].scrollIntoView();
    if (current.chapter.next) return navigate(readHref(current.chapter.next));
    toast('No next chapter yet');
  };
  const goPrev = () => {
    const i = sections.indexOf(current);
    if (sections[i - 1]) return sections[i - 1].scrollIntoView();
    if (current.chapter.prev) return navigate(readHref(current.chapter.prev));
    toast('This is the first chapter');
  };

  const onKey = (e) => {
    if (e.target.closest('input, select, textarea, dialog') || e.altKey || e.metaKey || e.ctrlKey) return;
    if (e.key === 'ArrowRight') goNext();
    if (e.key === 'ArrowLeft') goPrev();
  };

  // Swipe: quick horizontal flick. Touches near the edges are left to Android's back gesture.
  let touch = null;
  const onTouchStart = (e) => {
    const t = e.touches[0];
    touch = e.touches.length === 1 && t.clientX > 24 && t.clientX < innerWidth - 24 ? { x: t.clientX, y: t.clientY, at: Date.now() } : null;
  };
  const onTouchEnd = (e) => {
    if (!touch) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - touch.x;
    const dy = t.clientY - touch.y;
    const quick = Date.now() - touch.at < 600;
    touch = null;
    if (quick && Math.abs(dx) > 70 && Math.abs(dx) > 2 * Math.abs(dy) && !getSelection().toString()) (dx < 0 ? goNext : goPrev)();
  };

  // Keep the screen on while reading.
  let wakeLock = null;
  const keepAwake = async () => {
    if (document.visibilityState === 'hidden') flushSave?.();
    if (document.visibilityState !== 'visible' || wakeLock) return;
    wakeLock = await navigator.wakeLock?.request('screen').catch(() => null);
    wakeLock?.addEventListener('release', () => (wakeLock = null));
  };
  keepAwake();

  addEventListener('scroll', onScroll, { passive: true });
  addEventListener('keydown', onKey);
  view.addEventListener('touchstart', onTouchStart, { passive: true });
  view.addEventListener('touchend', onTouchEnd, { passive: true });
  document.addEventListener('visibilitychange', keepAwake);
  cleanup = () => {
    removeEventListener('scroll', onScroll);
    removeEventListener('keydown', onKey);
    view.removeEventListener('touchstart', onTouchStart);
    view.removeEventListener('touchend', onTouchEnd);
    document.removeEventListener('visibilitychange', keepAwake);
    observer.disconnect();
    cancelAnimationFrame(frame);
    clearTimeout(saveTimer);
    flushSave?.();
    wakeLock?.release().catch(() => {});
    $('#dl').onclick = null;
  };
}

route();

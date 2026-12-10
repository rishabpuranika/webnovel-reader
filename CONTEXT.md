# Webnovel Reader: context for continuing this work

Last updated 10 Dec 2026. Read this first, then `README.md` (how to use it) and the code.

## What it is

A self-hosted, ad-free webnovel reader for one person: reading mostly on an Android phone, sometimes
on a laptop. A small Node server opens each chapter in a hidden Chromium, keeps only the story text,
and serves a clean reader web app (an installable PWA). The library and reading position live on the
server, so every device stays in sync. The phone reaches the server privately through Tailscale.

Sites it targets: free aggregators (FreeWebNovel, NovelFire, NovelBin…), WebNovel, Wuxiaworld,
Royal Road, and any other site through a pasted or shared link.

## Current state

- **Runs** as a Docker container on a work MacBook (Apple Silicon), started and stopped by hand
  with `start-mac.command` / `stop-mac.command`. `start-mac.command` also runs
  `tailscale serve --bg 4100` and writes the phone address to `data/phone-url`.
- **Phone** opens the Mac's private `https://<mac>.<tailnet>.ts.net` address (Tailscale on a
  personal account, not the work one). The same account also has a Windows PC and a Mac mini.
- **Git:** `github.com:rishabpuranika/webnovel-reader`, branch `main`.
  `.github/workflows/docker.yml` builds a multi-arch image (amd64 + arm64) on every push to `main`
  and publishes `ghcr.io/rishabpuranika/webnovel-reader:latest`. `compose.yaml` names that image
  and also keeps `build: .`.
- **Not committed yet** (as of this file): the security hardening, made in `Dockerfile`,
  `compose.yaml`, `browser.js`, `README.md` and the new `seccomp_profile.json`, plus this file.
  Until it's pushed, the published image doesn't have Chrome's sandbox turned on.
- **Tests:** `npm test`, 18 unit tests for the pure rules in `lib.js`, all passing.

## How it works

```
phone / laptop browser                Mac (Docker container, 127.0.0.1:4100 only)
  reader app (public/)  ── https ──▶  tailscale serve ──▶  server.js (node:http)
  - renders plain text only                                  ├─ hidden Chromium (playwright-core)
  - service worker: offline                                  │    one fresh context per page load
  - Cache Storage: downloads                                 │    Readability → text pieces
                                                             └─ data/ (library, history, logins)
```

1. The client asks `GET /api/chapter?url=…`.
2. The server checks the URL: http(s) only, no localhost or private IPs.
3. It opens the page in a fresh browser context, injects Mozilla Readability, and turns the article
   into paragraphs of `{t, i?, b?}` text pieces (italics and bold, no HTML).
4. It drops watermark lines, finds next/prev links, caches the chapter in memory and prefetches the
   next one.
5. The client builds `<p>/<em>/<strong>` itself with `textContent`, so no site markup ever reaches
   the reader.

## Files

| File | What it does |
|---|---|
| `server.js` | HTTP server and API, hidden-browser pages, chapter extraction, search, chapter lists, library store, read log and stats, site status, phone address and QR code |
| `lib.js` | Pure, tested rules: novel keys from URLs, chapter numbering, watermark filter, URL safety, link picking, title cleanup, `countNewChapters`, `readingStats`, `SOURCES` (search URLs) |
| `browser.js` | Launches Chromium (`CHROME_CHANNEL`, sandbox on) and makes per-page contexts with a matching user agent and saved logins |
| `login.js` | `npm run login -- <site>`: a visible Chrome where the user logs in or passes a human check; saves cookies to `data/logins.json` |
| `public/` | The app: `index.html`, `app.js` (all views), `style.css` (4 themes), `sw.js` (offline), manifest with a share target, icons |
| `Dockerfile`, `compose.yaml`, `seccomp_profile.json` | Hardened container (see Decisions) |
| `start-mac.command`, `stop-mac.command` | Double-click start and stop on the Mac |
| `.github/workflows/docker.yml` | CI image build to GHCR |
| `test/lib.test.js` | Unit tests |

**API:**

| Endpoint | Purpose |
|---|---|
| `GET /api/chapter?url=` | One clean chapter |
| `GET /api/search?q=&source=i`, `GET /api/sources` | Search, one site per request |
| `GET /api/novel?url=` | A novel's chapter list, with chapter numbers |
| `GET /api/library` | The library |
| `GET /api/updates` | The library, after checking caught-up novels for new chapters |
| `POST /api/progress` | Save reading progress |
| `DELETE /api/library?novel=` | Remove a novel |
| `GET /api/history`, `GET /api/stats?tz=` | History and reading stats |
| `GET /api/status[?fresh]` | Live check of each site |
| `GET`/`POST /api/phone`, `GET /api/phone-qr.svg` | The phone address and its QR code |

**Data, all in `data/` (gitignored; bind-mounted into the container):**

| File | Contents |
|---|---|
| `library.json` | Novels and progress, keyed by novel URL; the newest `updatedAt` wins |
| `history.jsonl` | One line per chapter opened, logged when progress moves to a new chapter |
| `logins.json` | Site cookies from `npm run login` |
| `phone-url` | The phone address |

Offline downloads are **not** on the server. They live in each device's Chrome (Cache Storage
`chapters`, with the index in localStorage `offline`), tied to the address they were saved from.

## Features done

- **Reading:** clean text with italics and bold, watermark lines removed, Prev/Next, ← → keys,
  swipe (ignoring the screen edges, where Android's back gesture lives), endless scroll, progress
  saved and restored to the exact spot, screen kept awake.
- **Display settings** (per device): 4 themes, text size, line spacing, text width, font, endless
  scroll on/off.
- **Library and sync:** search across sources, chapter lists with numbers and a find box (number or
  title, plus "open chapter N" when the list is partial), "N new" badges for caught-up novels
  (checked on library open and hourly).
- **Offline:** download the next 10/25/50/100 or all remaining chapters, with Stop. A service worker
  serves saved chapters; progress made offline is queued and sent later.
- **☰ menu:** Continue reading, Library, New chapters, Downloads, History, Reading stats (tiles and a
  7-day chart), Site status, and Open on phone & help (with a QR code).
- **Phone:** installable app, Share → Reader, a laptop bookmarklet.
- **Runs on** Mac and Windows: natively (`npm start`) or in Docker.

## Site support (verified Nov–Dec 2026)

| Site | Chapters | Search | Chapter list |
|---|---|---|---|
| FreeWebNovel | ✓ | ✓ (`?keyword=`) | Partial (first ~40 + latest); "open chapter N" covers the rest |
| NovelFire (redirects to novelphoenix.com) | ✓ | ✓ | First 100 + latest, via its `/chapters` page |
| WebNovel | ✓ (Next/Prev from `<link rel>` in the page head) | ✓ | Full, via the `/book/<id>/catalog` page |
| Royal Road | ✓ | ✓ | Full (read from the HTML as served; the page's script trims it to 20) |
| Wuxiaworld | ✓ | ✗ (search runs only inside its app) | Full (clicks the Chapters tab and opens each volume) |
| NovelBin | ✗ (returns HTTP 503 to everything since Nov 2026) | ✗ | ✗ |
| Scribble Hub | Not tested | ✗ (blocks automated search) | — |

## Decisions, and why (don't undo these without a reason)

1. **A fresh browser context for every page load.** Cloudflare stores its verdict on a headless
   browser in a cookie; a reused profile got challenged on every visit after the first.
2. **One page at a time per site** (`oneAtATime`). Bursts of requests got the browser flagged.
3. **A normal Chrome user agent** whose OS and version match the running browser. This keeps
   cookies from `npm run login` valid. No stealth tricks; CAPTCHAs are never solved by the code.
4. **Text pieces, not HTML**, from server to client. Site markup can never run in the reader.
5. **The server listens on `127.0.0.1` only**; the phone comes in through `tailscale serve`.
   Android needs an https address for the service worker, offline mode and installing the app.
   Never turn on Tailscale Funnel: the app has no login of its own.
6. **URL safety:** `checkUrl` plus route-level blocking of private IPs in the browser, so pages
   can't read local files or reach the local network.
7. **The latest chapter is never cached.** Its Next link appears once the site publishes more. On
   the phone, a saved latest chapter re-checks the server; on a slow reply it shows the saved copy
   now and the fresh one next time.
8. **Chapter-list links come from both the live page and the HTML as served** (Royal Road trims the
   list with a script).
9. **Chapter numbers:** from "Chapter N" in the title or the path, "N. title", or a row's leading
   number (WebNovel). Sorted when every entry has one. When no entry has one, use the position.
   When only some do, keep page order and leave the rest blank. A "ch" in a URL only counts as a
   chapter after a non-letter (so `watch_967…` isn't chapter 967).
10. **Security hardening.** Chrome's sandbox is on (`chromiumSandbox: true`; Playwright defaults
    it off). The container:
    - is read-only except `data/`, `/tmp` and `/home/node`;
    - runs as user `node`, with the app files owned by root;
    - has `cap_drop: ALL` plus only `cap_add: SYS_CHROOT`, which Chrome's sandbox needs. Without
      it, Chrome fails with `sys_chroot … Check failed`;
    - sets `no-new-privileges`;
    - uses Playwright's `seccomp_profile.json` (v1.64.1).

    Checked live: each page process runs in its own user, process and network namespaces.
11. **History and stats come from the server's read log**, so they cover every device. Days use the
    client's time zone (`tz` = `getTimezoneOffset`). Reading time is estimated from the gaps
    between chapters, with breaks over 30 minutes left out.

## Running it: cheat sheet

```bash
# Docker on the Mac (what's used now)
./start-mac.command        # starts Docker Desktop if needed, builds/starts, phone address, opens the app
./stop-mac.command
docker compose logs -f

# Without Docker
npm install && npm start   # needs Node 22+ and Google Chrome

# Tests
npm test

# A site wants a login or a human check (visible Chrome; writes data/logins.json)
npm run login -- https://www.webnovel.com
```

Windows (always on): Docker Desktop with "start when you sign in", then `docker compose up -d`, then
`tailscale serve --bg 4100`, and set Windows not to sleep while plugged in. See the README.

## Gotchas learned the hard way

- Playwright catches SIGTERM and closes Chrome but leaves the HTTP server running; `server.js` exits
  on SIGTERM itself. Ctrl+C works.
- `lsof -ti tcp:4100` also lists browser keep-alive connections. Use `lsof -ti tcp:4100 -sTCP:LISTEN`.
- Docker Desktop can hang after a quick quit and reopen, and then `docker info` hangs too. Check
  the engine with `curl --unix-socket ~/.docker/run/docker.sock http://localhost/_ping`.
- Right after `docker compose up`, the port accepts connections before Node is listening; wait for
  `/api/sources` to answer.
- The container is read-only, so `docker cp` fails. Pipe scripts in instead:
  `docker exec -i webnovel-reader node - < script.js`.
- Claude's in-app browser pane can't register service workers. Test offline mode in real Chrome
  (Playwright with `context.setOffline(true)`).
- Inside the container `/proc`, Chrome joins its arguments into one string; match with `includes`.
  Don't count your own checking script as a Chrome process.

## Open items and ideas

- **Commit and push** the hardening and this file, so CI publishes the hardened image.
- **README:** mention the `docker compose pull` route (using the GHCR image) next to the
  `--build` route.
- **Move the reader off the work laptop** to the Windows PC or Mac mini. On the work laptop the
  container can reach whatever network the laptop is on, and company tools may log the novel-site
  traffic.
- **Every month or so:** `npm install playwright-core@latest`, get the matching
  `seccomp_profile.json` (Playwright repo, `utils/docker/`, at the new version's tag), and rebuild.
- **Not yet confirmed on the real phone:** airplane-mode offline reading, Share → Reader, installing
  the app. Reading on the phone does work.
- **Ideas not built:**
  - bookmarks inside a chapter;
  - read-aloud;
  - automatic download of new chapters;
  - blocking the container's access to private networks;
  - trimming `history.jsonl` once it gets large (it stays in memory);
  - NovelBin support if it comes back (its search template is already in `SOURCES`).

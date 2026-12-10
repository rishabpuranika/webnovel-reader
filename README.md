# Webnovel Reader

Read webnovels without ads, pop-ups or watermark lines, on the laptop and on your Android phone.
Your library and reading position sync between the two.

A small server on your laptop (Mac or Windows) opens each chapter in a hidden Google Chrome, keeps
only the story text (italics and bold included), and shows it in a clean reader. The phone reaches
the laptop through Tailscale, from home Wi-Fi or mobile data.

## Start

Needs **Node.js 22 or newer** (https://nodejs.org, the LTS installer) and **Google Chrome**.
On Windows, run these in PowerShell or Command Prompt inside this folder; on a Mac, in Terminal.
Moving it to another laptop: copy the folder without `node_modules`; copy `data/` too to keep
your library.

```bash
npm install
npm start
```

Open http://localhost:4100 on the laptop. Stop the server with Ctrl+C.
While it runs, the laptop won't go to sleep on its own (closing the lid still sleeps it,
unless your power settings say otherwise).

## On the phone (one-time setup)

1. Install **Tailscale** on the laptop (https://tailscale.com/download) and on the phone (Play Store).
   Sign in to the same account on both.
2. On the laptop, with the reader running: `npm run remote`. This prints an address like
   `https://your-laptop.tail1234.ts.net`. Only your own devices can open it.
   If it asks you to enable HTTPS certificates, open the link it prints, enable them, and run it again.
   Don't turn on Tailscale Funnel; that would make it public.
3. Open that address in Chrome on the phone, then use **⋮ → Add to Home screen / Install app**.

The server only listens on the laptop itself, so other people on the same Wi-Fi can't use it.

## Docker on a Mac: start and stop with a double-click

Needs Docker Desktop. No Node.js or Chrome needed on the Mac for this.

- **Start:** double-click `start-mac.command`. It starts Docker Desktop if needed, starts the
  reader, turns on the phone address (when Tailscale is connected) and opens the reader. It also
  keeps the Mac from idle-sleeping while the reader runs.
- **Stop:** double-click `stop-mac.command`. It stays stopped until you start it again. Your library
  stays in the `data` folder. Quit Docker Desktop too if you want the memory back.

The first start builds the image (a few minutes); later starts take seconds and pick up code
changes automatically.

## Always on: Docker on a Windows laptop

With this, the reader starts by itself whenever you sign in to Windows. Nothing to run by hand.

1. Install **Docker Desktop** (https://www.docker.com/products/docker-desktop/). In its
   Settings → General, keep **Start Docker Desktop when you sign in to your computer** on.
2. Copy this folder to the laptop (no `node_modules` needed). Copy `data/` too to keep your library.
3. In PowerShell inside the folder (first time takes a few minutes; the image is about 2 GB):
   ```bash
   docker compose up -d --build
   ```
4. With Tailscale signed in on the laptop (same account as the phone):
   ```bash
   tailscale serve --bg 4100
   ```
   Open the `https://…ts.net` address it prints on the phone and install the app from there.
5. Windows Settings → System → Power → **When plugged in, put my device to sleep after: Never**.
   Docker can't keep Windows awake; if the laptop sleeps, the phone falls back to downloaded chapters.

Day to day: `docker compose logs -f` shows what it's doing, `docker compose up -d --build` applies
code changes, and `docker compose down` stops it until you run `up` again. Your library stays in
the `data` folder on the laptop, so rebuilding never loses it.

Site logins: `npm run login` needs a visible browser, which the container doesn't have. If a site
needs one, install Node.js on the laptop and run `npm install` and `npm run login -- <site>` in
this folder; it writes `data/logins.json`, which the container uses. Logins carry over; a passed
"human check" may not, since the container runs its own Chromium.

## Using it

- **Search** at the top searches FreeWebNovel, NovelFire, WebNovel, Royal Road and NovelBin, and
  filters your library as you type. You can also paste any chapter link there.
- **Phone:** in Chrome on any novel site, tap **Share → Reader** and the chapter opens clean.
- **Laptop:** drag the "Read in Reader" link from the home page to the bookmarks bar, then click it
  on any chapter page.
- **☰ menu:** Continue reading, Library, New chapters, Downloads (what's saved on this device),
  History and Reading stats (from every device), Site status (which novel sites work right now),
  and Open on phone & help (the phone address with a QR code to scan).
- **Chapters:** each novel's list shows chapter numbers; search it by number or title. If the site
  only lists some chapters, typing a number still offers to open that chapter.
- **Reader:** ← → keys or a quick left/right swipe change chapter. With endless scroll on, the
  next chapter loads below the current one. **Aa** sets theme, text size, spacing, width and font
  (saved per device).
- **New chapters:** once you reach a novel's latest chapter, the library checks it for new ones
  (when you open the library, at most every 15 minutes, and hourly while the server runs) and
  shows a badge like "3 new". It only reads ahead to count; nothing is downloaded until you read or
  tap Download.
- **Offline:** ⬇ in the reader (or Download in the library) saves the next 10–100 chapters on
  that device. Keep the page open until it says "Saved". Saved chapters open even with no signal
  or when the laptop is asleep. Progress made offline is sent when the laptop is reachable again.

## A site wants a login or a "human check"

```bash
npm run login -- https://www.webnovel.com
```

This opens a normal Chrome window. Log in or pass the check, then press Enter in the terminal.
The cookies are saved to `data/logins.json` and used for every page after that. The reader never
solves CAPTCHAs itself; if a site keeps asking, use "Open original".

## Safety

Novel sites are untrusted pages, so the reader keeps them away from your devices:

- Your phone and laptop never load the site itself, only the chapter as plain text. "Open original"
  is the exception: that opens the real site in your browser.
- The site's code runs only in the hidden browser, with Chrome's own sandbox on: every page runs in
  a separate process with its own user, process and network space.
- In Docker the container also gets as little as possible: it runs as a plain user, everything is
  read-only except `data/` and `/tmp`, it can't gain privileges, and it keeps only the one permission
  Chrome's sandbox needs (`SYS_CHROOT`). `seccomp_profile.json` is Playwright's own security profile for
  running Chrome in Docker on untrusted sites.
- Docker is the safer way to run it. With `npm start` the sandbox is on too, but the server runs as
  your own user.

**Keep the hidden browser up to date** (browser updates are the security fixes). With Docker, its
Chromium is the one that comes with the installed Playwright version, so every month or so:

```bash
npm install playwright-core@latest
```

Then get the matching `seccomp_profile.json` from Playwright's repository (`utils/docker/` at the new
version's tag) and double-click `start-mac.command` (or run `docker compose up -d --build`) to rebuild.
With `npm start`, the reader uses your installed Google Chrome, which updates itself.

## Notes

- Sites change their layouts and domains. If a site stops showing up in search, fix its URL in
  `SOURCES` in `lib.js`. Wuxiaworld and Scribble Hub aren't searchable, but their chapters open
  from a pasted or shared link.
- The chapter list shows what the novel's page lists (sometimes only the first page). Next/Prev in
  the reader always work.
- Your data lives in `data/`: `library.json` (library and progress) and `logins.json` (site
  cookies). Keep `logins.json` private.

## Develop

`npm test` runs the unit tests for the URL, text-cleanup and link-picking rules in `lib.js`.

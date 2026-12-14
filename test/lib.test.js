import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chapterTitle, checkUrl, countNewChapters, isTailscaleUrl, readingStats, dropRepeatedTitle, fillChapterGaps, isJunk, searchTemplate, searchUrl, novelOf, novelPage, pickChapterLinks, pickSearchResults, resolveNovel, tidyParagraphs, tocLink } from '../lib.js';

test('novelOf handles the common chapter URL shapes', () => {
  const cases = [
    ['https://novelbin.com/b/shadow-slave/chapter-12-the-end', 'https://novelbin.com/b/shadow-slave', 'Shadow Slave'],
    ['https://freewebnovel.com/novel/solo-leveling/chapter-1', 'https://freewebnovel.com/novel/solo-leveling', 'Solo Leveling'],
    ['https://readnovelfull.com/shadow-slave/chapter-1.html', 'https://readnovelfull.com/shadow-slave', 'Shadow Slave'],
    ['https://www.wuxiaworld.com/novel/martial-world/mw-chapter-1', 'https://www.wuxiaworld.com/novel/martial-world', 'Martial World'],
    [
      'https://www.royalroad.com/fiction/21220/mother-of-learning/chapter/301778/1-good-morning-brother',
      'https://www.royalroad.com/fiction/21220/mother-of-learning',
      'Mother Of Learning',
    ],
    [
      'https://www.webnovel.com/book/lord-of-the-mysteries_11022733006234505/crimson_30140862502330012',
      'https://www.webnovel.com/book/lord-of-the-mysteries_11022733006234505',
      'Lord Of The Mysteries',
    ],
  ];
  for (const [url, novelUrl, novelTitle] of cases) assert.deepEqual(novelOf(url), { novelUrl, novelTitle }, url);
});

test('novelPage gives the same key as novelOf for the same novel', () => {
  assert.equal(novelPage('https://readnovelfull.com/shadow-slave.html').novelUrl, novelOf('https://readnovelfull.com/shadow-slave/chapter-1.html').novelUrl);
  assert.equal(novelPage('https://novelbin.com/b/shadow-slave/').novelUrl, 'https://novelbin.com/b/shadow-slave');
});

test('isJunk drops watermarks and keeps story text', () => {
  for (const junk of [
    'This chapter is updated by novelbin.com',
    'Read latest chapters at freewebnovel . com',
    'Visit lightnovelpub.net for the best novel reading experience',
    'Find the original at mysite.org',
    'nоvеlbin: n0velbin.c0m',
  ]) assert.ok(isJunk(junk), junk);
  for (const story of [
    'Sunny read the latest report on the Nightmare Spell before going to sleep.',
    '"I will find you," he said.',
    `${'A long paragraph mentioning novelbin.com. '.repeat(6)}`,
  ]) assert.ok(!isJunk(story), story);
});

test('checkUrl allows public http(s) only', () => {
  assert.equal(checkUrl('https://novelbin.com/b/x'), 'https://novelbin.com/b/x');
  for (const bad of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'chrome://settings',
    'http://localhost:4100/api/library',
    'http://127.0.0.1/',
    'http://2130706433/', // 127.0.0.1 written as a number
    'http://192.168.1.1/',
    'http://10.0.0.5/',
    'http://172.20.1.1/',
    'http://[::1]/',
    'http://router.local/',
    'not a url',
  ]) assert.throws(() => checkUrl(bad), undefined, bad);
});

test('pickSearchResults keeps novel links that match the query', () => {
  const page = 'https://novelbin.com/search?keyword=shadow+slave';
  const links = [
    { href: 'https://novelbin.com/b/shadow-slave', text: '' }, // cover image
    { href: 'https://novelbin.com/b/shadow-slave', text: ' Shadow  Slave \nRank 1\n3232 Chapters' },
    { href: 'https://novelbin.com/b/shadow-slave/chapter-2500', text: 'Shadow Slave Chapter 2500' },
    { href: 'https://novelbin.com/search?keyword=shadow+slave&page=2', text: 'Shadow Slave page 2' },
    { href: 'https://other.com/shadow-slave', text: 'Shadow Slave' },
    { href: 'https://novelbin.com/b/slave-of-the-shadow', text: 'Slave of the Shadow' },
    { href: 'https://novelbin.com/genre/fantasy', text: 'Fantasy' },
  ];
  assert.deepEqual(pickSearchResults(links, 'Shadow slave', page), [
    { title: 'Shadow Slave', url: 'https://novelbin.com/b/shadow-slave' },
    { title: 'Slave of the Shadow', url: 'https://novelbin.com/b/slave-of-the-shadow' },
  ]);
});

test('pickChapterLinks keeps chapters in reading order', () => {
  const novel = 'https://novelbin.com/b/shadow-slave';
  const links = [
    { href: 'https://novelbin.com/b/shadow-slave/chapter-3-c', text: 'Chapter 3 C' }, // "latest" box
    { href: 'https://novelbin.com/b/shadow-slave#tab-chapters', text: 'Chapters' },
    { href: 'https://novelbin.com/b/shadow-slave/reviews', text: 'Reviews' },
    { href: 'https://novelbin.com/b/shadow-slave/chapter-1-a', text: 'Chapter 1 A' },
    { href: 'https://novelbin.com/b/shadow-slave/chapter-2-b', text: 'Chapter 2 B' },
    { href: 'https://novelbin.com/b/shadow-slave/chapter-3-c', text: 'Chapter 3 C' },
    { href: 'https://novelbin.com/b/other/chapter-1', text: 'Chapter 1' },
  ];
  assert.deepEqual(
    pickChapterLinks(links, novel).map((c) => c.title),
    ['Chapter 1 A', 'Chapter 2 B', 'Chapter 3 C'],
  );
  // No chapter numbers (webnovel-style ids): keep page order.
  const wn = 'https://www.webnovel.com/book/lotm_110227';
  assert.deepEqual(
    pickChapterLinks(
      [
        { href: `${wn}/crimson_301`, text: 'Crimson' },
        { href: `${wn}/situation_302`, text: 'Situation' },
      ],
      wn,
    ).map((c) => c.title),
    ['Crimson', 'Situation'],
  );
});

test('tidyParagraphs merges, trims and drops junk and bad pieces', () => {
  const input = [
    [{ t: '  He said ' }, { t: 'no', i: 1 }, { t: '.', i: 0 }, { t: ' ' }],
    [{ t: 'Read latest chapters at novelbin.com' }],
    [{ t: '   ' }],
    [{ t: 'Bold', b: true }, { t: ' and bold', b: 1 }, { t: '<img onerror=x>' }],
    'not a paragraph',
    [{ t: 42 }, null, { x: 'y' }],
  ];
  assert.deepEqual(tidyParagraphs(input), [
    [{ t: 'He said ' }, { t: 'no', i: 1 }, { t: '.' }],
    [{ t: 'Bold and bold', b: 1 }, { t: '<img onerror=x>' }],
  ]);
});

test('pickChapterLinks prefers numbered titles; tocLink finds the chapter-list page', () => {
  const novel = 'https://novelfire.net/book/shadow-slave';
  const links = [
    { href: `${novel}/chapter-1`, text: 'READ NOW' },
    { href: `${novel}/chapters`, text: 'Chapters' },
    { href: `${novel}/chapter-1`, text: '1\nChapter 1: Nightmare Begins\n4 years ago' },
  ];
  assert.deepEqual(pickChapterLinks(links, novel), [{ title: 'Chapter 1: Nightmare Begins', url: `${novel}/chapter-1`, n: 1 }]);
  assert.equal(tocLink(links, novel), `${novel}/chapters`);
  assert.equal(tocLink([{ href: `${novel}/reviews`, text: 'Reviews' }], novel), null);
});

test('chapterTitle strips novel and site names; dropRepeatedTitle drops a heading paragraph', () => {
  assert.equal(chapterTitle('Shadow Slave - Chapter 2: Slave Caravan - Free Web Novel', 'Shadow Slave'), 'Chapter 2: Slave Caravan');
  assert.equal(chapterTitle('1. Good Morning Brother - Mother of Learning', 'Mother Of Learning'), '1. Good Morning Brother');
  assert.equal(chapterTitle('Shadow Slave - Chapter 1 - 1: Nightmare Begins - Novel Phoenix', 'Shadow Slave'), 'Chapter 1 - 1: Nightmare Begins');
  assert.equal(chapterTitle('Crimson', 'Lord Of The Mysteries'), 'Crimson');
  const paras = [[{ t: 'Chapter 2: Slave Caravan' }], [{ t: 'Story.' }]];
  assert.deepEqual(dropRepeatedTitle(paras, 'Shadow Slave - Chapter 2: Slave Caravan - Free Web Novel'), [[{ t: 'Story.' }]]);
  assert.deepEqual(dropRepeatedTitle([[{ t: 'Story.' }]], 'Chapter 2'), [[{ t: 'Story.' }]]);
});

test('resolveNovel maps WebNovel short chapter links to the long novel URL', () => {
  const short = 'https://www.webnovel.com/book/22196546206090805/59606162361867867';
  const links = [
    { href: 'https://www.webnovel.com/book/other-book_11111111' },
    { href: 'https://www.webnovel.com/book/shadow-slave_22196546206090805' },
  ];
  assert.deepEqual(resolveNovel(short, links), {
    novelUrl: 'https://www.webnovel.com/book/shadow-slave_22196546206090805',
    novelTitle: 'Shadow Slave',
  });
  assert.deepEqual(resolveNovel('https://novelbin.com/b/shadow-slave/chapter-2', links), novelOf('https://novelbin.com/b/shadow-slave/chapter-2'));
});

test('countNewChapters follows Next links and caps the count', async () => {
  const chain = (n) => async (url) => {
    const i = Number(url);
    return { next: i < n ? String(i + 1) : null };
  };
  assert.equal(await countNewChapters('10', chain(10)), 0);
  assert.equal(await countNewChapters('10', chain(13)), 3);
  assert.equal(await countNewChapters('10', chain(15)), 5);
  assert.equal(await countNewChapters('10', chain(99)), 6);
});

test('WebNovel: catalog link by numeric id, button titles replaced, rows sorted by their number', () => {
  const novel = 'https://www.webnovel.com/book/reincarnated-as-the-heroes-guide_35794299300309005';
  assert.equal(
    tocLink([{ href: 'https://www.webnovel.com/book/35794299300309005/catalog', text: 'Table of Contents' }], novel),
    'https://www.webnovel.com/book/35794299300309005/catalog',
  );
  assert.equal(tocLink([{ href: 'https://www.webnovel.com/book/99999999/catalog', text: 'Other book' }], novel), null);
  const links = [
    { href: `${novel}/guide-the-apocalypse_961`, text: 'READ' },
    { href: `${novel}/level-22-dungeon_100`, text: 'Chapter 330: Level 22 Dungeon' }, // "latest" box
    { href: `${novel}/guide-the-apocalypse_961`, text: '1\nGuide The Apocalypse\n4 months ago' },
    { href: `${novel}/introductory-quest_962`, text: '2\nIntroductory Quest\n4 months ago' },
    { href: `${novel}/level-22-dungeon_100`, text: '330\nLevel 22 Dungeon\n2 days ago' },
  ];
  assert.deepEqual(
    pickChapterLinks(links, novel).map((c) => c.title),
    ['Guide The Apocalypse', 'Introductory Quest', 'Chapter 330: Level 22 Dungeon'],
  );
});

test('pickChapterLinks numbers: from titles, Royal Road "12. …", WebNovel rows, else position', () => {
  const nums = (links, novel) => pickChapterLinks(links, novel).map((c) => [c.n, c.title]);
  const rr = 'https://www.royalroad.com/fiction/21220/mother-of-learning';
  assert.deepEqual(
    nums([{ href: `${rr}/chapter/2/x`, text: '2. Life’s Little Problems' }, { href: `${rr}/chapter/1/y`, text: '1. Good Morning Brother' }], rr),
    [[1, '1. Good Morning Brother'], [2, '2. Life’s Little Problems']],
  );
  // Royal Road fiction without numbered titles: the full list is in order, so position.
  assert.deepEqual(
    nums([{ href: `${rr}/chapter/7/a`, text: 'Prologue' }, { href: `${rr}/chapter/8/b`, text: 'The Beginning' }], rr),
    [[1, 'Prologue'], [2, 'The Beginning']],
  );
  // Some numbered, some not (a "Prologue" before "1. …"): keep page order, no guessing.
  assert.deepEqual(
    nums([{ href: `${rr}/chapter/7/a`, text: 'Prologue' }, { href: `${rr}/chapter/8/b`, text: '1. Start' }], rr),
    [[null, 'Prologue'], [1, '1. Start']],
  );
  // Titles that merely start with a number are not chapter numbers.
  assert.deepEqual(nums([{ href: `${rr}/chapter/9/c`, text: '2077 Begins' }], rr), [[1, '2077 Begins']]);
});

test('chapter numbers: "watch_967…" in a link is not a number; bare "Chapter N" gives way to the real title', () => {
  const wn = 'https://www.webnovel.com/book/x_35794299300309005';
  assert.deepEqual(
    pickChapterLinks([{ href: `${wn}/night-watch_96783599965108850`, text: '331\nNight Watch' }], wn).map((c) => [c.n, c.title]),
    [[331, 'Night Watch']],
  );
  const wx = 'https://www.wuxiaworld.com/novel/martial-world';
  assert.deepEqual(
    pickChapterLinks(
      [
        { href: `${wx}/mw-chapter-2256`, text: 'Chapter 2256' },
        { href: `${wx}/mw-chapter-2256`, text: 'Afterword\n2019.04.25\n·\n4' },
      ],
      wx,
    ).map((c) => [c.n, c.title]),
    [[2256, 'Afterword']],
  );
});

test('chapter titles: dates, buttons and empty links give way to the real name', () => {
  const rr = 'https://www.royalroad.com/fiction/21220/mother-of-learning';
  assert.deepEqual(
    pickChapterLinks(
      [
        { href: `${rr}/chapter/9/new-story`, text: '6 years ago' },
        { href: `${rr}/chapter/9/new-story`, text: 'New story is out' },
        { href: `${rr}/chapter/10/empty`, text: '' },
      ],
      rr,
    ).map((c) => c.title),
    ['New story is out', 'Chapter 2'], // no numbers on the page: position, and that names the empty one
  );
});

test('Wuxiaworld: unnamed chapters read "Chapter N"; split chapters keep their order', () => {
  const wx = 'https://www.wuxiaworld.com/novel/martial-world';
  assert.deepEqual(
    pickChapterLinks(
      [
        { href: `${wx}/mw-chapter-314-02`, text: '' },
        { href: `${wx}/mw-chapter-314`, text: '' },
        { href: `${wx}/mw-chapter-1`, text: '' },
      ],
      wx,
    ).map((c) => [c.n, c.title, c.url.split('/').at(-1)]),
    [
      [1, 'Chapter 1', 'mw-chapter-1'],
      [314, 'Chapter 314', 'mw-chapter-314'],
      [314, 'Chapter 314', 'mw-chapter-314-02'],
    ],
  );
});

test('readingStats counts chapters per local day, streaks and reading time', () => {
  const H = 3600000;
  const now = Date.UTC(2026, 10, 10, 6, 0); // 10 Nov, 11:30 in India
  const ev = (hoursAgo, ch, novel = 'a') => ({ at: now - hoursAgo * H, novelUrl: novel, novelTitle: novel.toUpperCase(), chapterUrl: `${novel}/${ch}` });
  const history = [
    ev(0.5, 1), ev(0.4, 2), ev(0.3, 2), // today: chapters 1 and 2 (2 opened twice), 12 minutes apart
    ev(24, 3), // yesterday
    ev(48, 1, 'b'), // two days ago
    ev(24 * 5, 9, 'b'), // gap day before this, so not part of the streak
  ];
  const s = readingStats(history, now, -330);
  assert.equal(s.today, 2);
  assert.equal(s.streak, 3);
  assert.equal(s.week, 5);
  assert.equal(s.total, 5);
  assert.equal(s.minutesWeek, 12);
  assert.deepEqual(s.last7.map((d) => d.chapters), [0, 1, 0, 0, 1, 1, 2]);
  assert.deepEqual(s.topNovels, [{ novelTitle: 'A', chapters: 3 }, { novelTitle: 'B', chapters: 2 }]);
  // Nothing yet today: the streak still counts up to yesterday.
  assert.equal(readingStats(history.slice(3), now, -330).streak, 2);
});

test('isTailscaleUrl accepts only a bare https *.ts.net origin', () => {
  assert.ok(isTailscaleUrl('https://rupeekits-macbook-pro.tailc7172d.ts.net'));
  for (const bad of ['http://x.ts.net', 'https://x.ts.net/path', 'https://evil.com', 'https://ts.net.evil.com', 'javascript:x']) assert.ok(!isTailscaleUrl(bad), bad);
});

test('fillChapterGaps: FreeWebNovel ranges the site will not load become "Chapter N" from the URL pattern', () => {
  const base = 'https://freewebnovel.com/novel/the-world-after-the-fall/chapter-';
  const shown = [1, 2, 3, 245, 246, 247].map((n) => ({ title: `Chapter ${n}`, url: `${base}${n}`, n }));
  const all = fillChapterGaps(shown, 247);
  assert.equal(all.length, 247);
  assert.deepEqual(all[99], { title: 'Chapter 100', url: `${base}100`, n: 100 });
  assert.deepEqual(all.map((c) => c.n), Array.from({ length: 247 }, (_, i) => i + 1));
  assert.equal(all.at(-1).title, 'Chapter 247');
});

test('fillChapterGaps leaves lists alone when URLs follow no single pattern', () => {
  const mixed = [
    { title: 'A', url: 'https://x.com/n/chapter-1', n: 1 },
    { title: 'B', url: 'https://x.com/n/c-2-the-fight', n: 2 },
  ];
  assert.equal(fillChapterGaps(mixed, 50), mixed);
  const split = [{ title: 'A', url: 'https://x.com/n/chapter-3-02', n: 3 }];
  assert.equal(fillChapterGaps(split, 50), split);
  const unnumbered = [{ title: 'A', url: 'https://x.com/n/prologue', n: null }];
  assert.equal(fillChapterGaps(unnumbered, 50), unnumbered);
  assert.equal(fillChapterGaps(mixed, 0), mixed);
});

test('searchTemplate turns a results link for "test" into a search template', () => {
  assert.equal(searchTemplate('https://asurascans.com/browse/novels?q=test'), 'https://asurascans.com/browse/novels?q={q}');
  assert.equal(searchTemplate('https://x.com/search?type=novel&keyword=TEST&page=1'), 'https://x.com/search?type=novel&keyword={q}&page=1');
  assert.equal(searchTemplate('https://x.com/search/test/'), 'https://x.com/search/{q}/');
  assert.equal(searchTemplate('https://x.com/find?q={q}'), 'https://x.com/find?q={q}');
  assert.equal(searchTemplate('https://x.com/novels'), null);
  assert.equal(searchTemplate('https://x.com/search?q=testing'), null);
  assert.equal(searchTemplate('not a url'), null);
  const t = searchTemplate('https://asurascans.com/browse/novels?q=test');
  assert.equal(searchUrl({ search: t }, 'shadow slave'), 'https://asurascans.com/browse/novels?q=shadow%20slave');
});

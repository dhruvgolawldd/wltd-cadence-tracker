/* Run: node dev/test.js — unit + end-to-end tests of the Apps Script code against the in-memory mock. */
const assert = require('assert');
const { createApp } = require('./gas-mock');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { console.error('  ✗ ' + name + '\n    ' + (e.stack || e).split('\n').slice(0, 4).join('\n    ')); process.exitCode = 1; }
}

const { ctx } = createApp();
console.log('Cadence maths');
const camp = { start: '2026-12-01', end: '2026-12-10', target_per_day: 3 };
const posts = (dates) => dates.map((d, i) => ({ date: d, submitted_at: d + ' 10:00:0' + (i % 10) }));

test('expected = target x days inclusive, before end', () => {
  const s = ctx.cad_computePage({ status: 'active' }, camp, [], '2026-12-05');
  assert.strictEqual(s.days, 5); assert.strictEqual(s.expected, 15); assert.strictEqual(s.behind, 15);
});
test('expected caps at end date', () => {
  const s = ctx.cad_computePage({}, camp, [], '2026-12-25');
  assert.strictEqual(s.days, 10); assert.strictEqual(s.expected, 30); assert.strictEqual(s.state, 'completed');
  assert.strictEqual(s.todayTarget, 0);
});
test('before start: nothing expected', () => {
  const s = ctx.cad_computePage({}, camp, [], '2026-11-30');
  assert.strictEqual(s.expected, 0); assert.strictEqual(s.behind, 0); assert.strictEqual(s.state, 'upcoming');
});
test('override target wins', () => {
  const s = ctx.cad_computePage({ target_override: '4' }, camp, [], '2026-12-02');
  assert.strictEqual(s.expected, 8);
});
test('today progress separate from backlog', () => {
  // Days 1-2 complete (6), today (day 3) 1 of 3.
  const p = posts(['2026-12-01', '2026-12-01', '2026-12-01', '2026-12-02', '2026-12-02', '2026-12-02', '2026-12-03']);
  const s = ctx.cad_computePage({}, camp, p, '2026-12-03');
  assert.strictEqual(s.todayCount, 1); assert.strictEqual(s.behind, 2); assert.strictEqual(s.missed, 0); assert.strictEqual(s.tone, 'warn');
});
test('missed earlier days are red', () => {
  const p = posts(['2026-12-01', '2026-12-03', '2026-12-03', '2026-12-03']);
  const s = ctx.cad_computePage({}, camp, p, '2026-12-03');
  assert.strictEqual(s.behind, 5); assert.strictEqual(s.todayLeft, 0); assert.strictEqual(s.missed, 5); assert.strictEqual(s.tone, 'bad');
});
test('posts outside the range do not count', () => {
  const p = posts(['2026-11-30', '2026-12-01', '2026-12-11']);
  const s = ctx.cad_computePage({}, camp, p, '2026-12-20');
  assert.strictEqual(s.total, 1);
});
test('campaign summary: met only if every active page met; paused ignored', () => {
  const ok = { page: { status: 'active' }, stats: ctx.cad_computePage({}, camp, posts(Array(6).fill('2026-12-01')), '2026-12-02') };
  const paused = { page: { status: 'paused' }, stats: ctx.cad_computePage({ status: 'paused' }, camp, [], '2026-12-02') };
  let s = ctx.cad_summarizeCampaign(camp, [ok, paused], '2026-12-02');
  assert.strictEqual(s.cadenceMet, true); assert.strictEqual(s.pagesTotal, 1); assert.strictEqual(s.pagesPaused, 1);
  const bad = { page: {}, stats: ctx.cad_computePage({}, camp, [], '2026-12-02') };
  s = ctx.cad_summarizeCampaign(camp, [ok, bad], '2026-12-02');
  assert.strictEqual(s.cadenceMet, false); assert.strictEqual(s.pagesBehind, 1); assert.strictEqual(s.expectedPosts, 12);
});
test('daily series spans start..min(today,end)', () => {
  const s = ctx.cad_dailySeries(camp, [{ page: { status: 'active' }, posts: posts(['2026-12-02']) }], '2026-12-03');
  assert.strictEqual(JSON.stringify(s.map((d) => d.posts)), '[0,1,0]'); assert.strictEqual(s[0].expected, 3);
});
test('page added mid-campaign counts from its own start', () => {
  const s = ctx.cad_computePage({ start: '2026-12-04' }, camp, posts(['2026-12-02', '2026-12-04']), '2026-12-05');
  assert.strictEqual(s.days, 2); assert.strictEqual(s.expected, 6); assert.strictEqual(s.total, 1);
  const before = ctx.cad_computePage({ start: '2026-12-08' }, camp, [], '2026-12-05');
  assert.strictEqual(before.expected, 0); assert.strictEqual(before.todayTarget, 0); assert.strictEqual(before.tone, 'good');
  const ser = ctx.cad_dailySeries(camp, [{ page: {}, posts: [] }, { page: { start: '2026-12-02' }, posts: [] }], '2026-12-02');
  assert.strictEqual(JSON.stringify(ser.map((d) => d.expected)), '[3,6]');
});
test('month / year boundaries', () => {
  const c = { start: '2026-12-30', end: '2027-01-02', target_per_day: 2 };
  assert.strictEqual(ctx.cad_computePage({}, c, [], '2027-01-05').expected, 8);
});

console.log('Instagram links');
test('accepts reels, posts, tracking params, no scheme, username paths', () => {
  const a = ctx.ig_parsePostUrl('https://www.instagram.com/reel/C9xYz12AbcD/?igsh=MTc4MmM1YmI2Ng==');
  assert.ok(a.ok); assert.strictEqual(a.url, 'https://www.instagram.com/reel/C9xYz12AbcD/');
  assert.ok(ctx.ig_parsePostUrl('instagram.com/p/C9xYz12AbcD').ok);
  assert.strictEqual(ctx.ig_parsePostUrl('https://m.instagram.com/reels/C9xYz12AbcD').url, 'https://www.instagram.com/reel/C9xYz12AbcD/');
  assert.strictEqual(ctx.ig_parsePostUrl('https://www.instagram.com/some.user/reel/C9xYz12AbcD/').username, 'some.user');
});
test('rejects non-instagram and profile links', () => {
  assert.ok(!ctx.ig_parsePostUrl('https://evil.com/instagram.com/p/abcdef').ok);
  assert.ok(!ctx.ig_parsePostUrl('https://www.instagram.com/some.user/').ok);
  assert.ok(!ctx.ig_parsePostUrl('https://instagram.com.evil.io/p/abcdef').ok);
  assert.ok(!ctx.ig_parsePostUrl('').ok);
});
test('profile parsing', () => {
  assert.strictEqual(ctx.ig_parseProfile('@Show.FanClub').username, 'show.fanclub');
  assert.strictEqual(ctx.ig_parseProfile('https://www.instagram.com/series.memes/?hl=en').username, 'series.memes');
  assert.ok(!ctx.ig_parseProfile('not a user!').ok);
});

console.log('End to end (mock Sheets)');
const app = createApp({ now: '2026-12-03 11:00:00' });
const A = app.ctx;
let cid, pages;
test('create campaign and pages', () => {
  cid = A.apiSaveCampaign({ name: 'Test Show', platform: 'Netflix', target_per_day: 3, start: '2026-12-01', end: '2026-12-31', owner: 'owner@wldd.in' });
  const r = A.apiAddPages(cid, '@alpha.page\nhttps://www.instagram.com/beta_page/\ngamma 2\n@alpha.page\nhttps://www.instagram.com/p/ABCDEF123/');
  assert.strictEqual(JSON.stringify(r.added), JSON.stringify(['@alpha.page', '@beta_page', '@gamma']));
  assert.strictEqual(r.errors.length, 2);
  pages = A.apiGetCampaign(cid).pages;
  assert.strictEqual(pages.length, 3);
  pages.forEach((p) => assert.match(p.link, /\?t=[a-f0-9]{32}$/));
});
test('apiAddPages with a count-from date', () => {
  const r = A.apiAddPages(cid, 'late.joiner', '', '2026-12-03');
  const p = A.apiGetCampaign(cid).pages.find((x) => x.username === 'late.joiner');
  assert.strictEqual(p.start, '2026-12-03'); assert.strictEqual(p.stats.expected, 3); assert.strictEqual(p.stats.missed, 0);
  A.apiRemovePage(p.id, true);
});
test('validation of campaign input', () => {
  assert.throws(() => A.apiSaveCampaign({ name: 'x', target_per_day: 3, start: '2026-12-05', end: '2026-12-01', owner: 'a@b.co' }), /before start/);
  assert.throws(() => A.apiSaveCampaign({ name: '', target_per_day: 3, start: '2026-12-01', end: '2026-12-05', owner: 'a@b.co' }), /name/);
});
const tok = (u) => pages.find((p) => p.username === u).link.split('t=')[1];
test('handler submit: validation, duplicates, username check', () => {
  const t = tok('alpha.page');
  let s = A.apiHandlerSubmit(t, 'https://www.instagram.com/reel/AAAAA11111/?igsh=x');
  assert.ok(s.submit.ok, s.submit.error); assert.strictEqual(s.stats.todayCount, 1);
  s = A.apiHandlerSubmit(t, 'https://www.instagram.com/reel/AAAAA11111/');
  assert.ok(!s.submit.ok); assert.match(s.submit.error, /Already added for this page/);
  s = A.apiHandlerSubmit(tok('beta_page'), 'https://www.instagram.com/p/AAAAA11111/');
  assert.match(s.submit.error, /another page/);
  s = A.apiHandlerSubmit(t, 'https://www.youtube.com/watch?v=1');
  assert.match(s.submit.error, /not an instagram/);
  s = A.apiHandlerSubmit(t, 'https://www.instagram.com/beta_page/reel/BBBBB22222/');
  assert.match(s.submit.error, /@beta_page/);
  s = A.apiHandlerSubmit(t, 'https://www.instagram.com/alpha.page/reel/BBBBB22222/');
  assert.ok(s.submit.ok);
  assert.strictEqual(s.recent.length, 2); assert.strictEqual(s.recent[0].url, 'https://www.instagram.com/reel/BBBBB22222/');
  // Days 1..3 x 3 = 9 expected, 2 posted
  assert.strictEqual(s.stats.expected, 9); assert.strictEqual(s.stats.behind, 7); assert.strictEqual(s.stats.missed, 6);
});
test('bad / old tokens are refused', () => {
  assert.ok(!A.apiHandlerGet('nope').ok);
  assert.ok(!A.apiHandlerGet('0'.repeat(32)).ok);
  const pid = pages.find((p) => p.username === 'gamma').id;
  const old = tok('gamma');
  const link = A.apiRegenerateLink(pid);
  assert.ok(!A.apiHandlerGet(old).ok);
  assert.ok(A.apiHandlerGet(link.split('t=')[1]).ok);
  pages = A.apiGetCampaign(cid).pages;
});
test('paused pages cannot submit and are excluded from cadence', () => {
  const p = pages.find((x) => x.username === 'gamma');
  A.apiUpdatePage(p.id, { status: 'paused' });
  const s = A.apiHandlerSubmit(tok('gamma'), 'https://www.instagram.com/reel/CCCCC33333/');
  assert.match(s.submit.error, /paused/);
  const c = A.apiGetCampaign(cid);
  assert.strictEqual(c.summary.pagesTotal, 2); assert.strictEqual(c.summary.pagesPaused, 1);
  assert.strictEqual(c.pages[c.pages.length - 1].username, 'gamma', 'paused sorted last');
});
test('behind pages sort first; cadence met when every page is caught up', () => {
  let c = A.apiGetCampaign(cid);
  assert.strictEqual(c.pages[0].username, 'beta_page');
  // Manager back-fills beta & alpha for earlier days.
  const ids = Object.fromEntries(c.pages.map((p) => [p.username, p.id]));
  let n = 0;
  for (const [u, need] of [['beta_page', 9], ['alpha.page', 7]]) {
    for (let i = 0; i < need; i++) {
      const day = ['2026-12-01', '2026-12-02', '2026-12-03'][i % 3];
      const r = A.apiAddPostManual(ids[u], 'https://www.instagram.com/reel/FILL' + String(n++).padStart(6, '0') + '/', day);
      assert.ok(r.ok, r.error);
    }
  }
  c = A.apiGetCampaign(cid);
  assert.strictEqual(c.summary.cadenceMet, true, JSON.stringify(c.summary));
  assert.strictEqual(c.series.length, 3);
  assert.strictEqual(c.leaderboard[0].total, 9);
});
test('manual add rejects future and pre-start dates', () => {
  const id = A.apiGetCampaign(cid).pages[0].id;
  assert.match(A.apiAddPostManual(id, 'https://www.instagram.com/reel/ZZZZZ99999/', '2026-12-04').error, /future/);
  assert.match(A.apiAddPostManual(id, 'https://www.instagram.com/reel/ZZZZZ99999/', '2026-11-01').error, /starts/);
});
test('CSV export', () => {
  const r = A.apiExportCsv(cid, 'summary');
  assert.match(r.filename, /^Test-Show-report-2026-12-03\.csv$/);
  assert.match(r.csv, /alpha\.page/); assert.match(r.csv, /cadence met/);
  const p = A.apiExportCsv(cid, 'posts');
  assert.strictEqual(p.csv.split('\r\n').length, 1 + 18);
});
test('access control: other managers cannot see; anonymous cannot call manager APIs', () => {
  app.state.user = 'other@wldd.in';
  assert.strictEqual(A.apiListCampaigns().length, 0);
  assert.throws(() => A.apiGetCampaign(cid), /not yours/);
  app.state.user = '';
  assert.throws(() => A.apiListCampaigns(), /sign in/);
  assert.ok(A.apiHandlerGet(tok('alpha.page')).ok, 'handlers still work anonymously');
  app.state.user = 'owner@wldd.in';
});
test('allowed_domain blocks outside accounts', () => {
  const sh = app.ss.getSheetByName('config');
  const row = sh.data.findIndex((l) => l[0] === 'allowed_domain');
  sh.data[row][1] = 'wldd.in';
  app.state.user = 'someone@gmail.com';
  assert.throws(() => A.apiBootstrap(), /sign in/);
  app.state.user = 'owner@wldd.in';
  assert.ok(A.apiBootstrap().isAdmin);
});
test('daily summary emails owners of active campaigns', () => {
  app.state.now = '2026-12-04 21:00:00';
  const n = A.sendDailySummary();
  assert.strictEqual(n, 1);
  assert.match(app.state.mail[0].subject, /2 pages behind/);
  assert.strictEqual(A.installDailyTrigger(), 21);
  assert.strictEqual(app.state.triggers.length, 1);
  A.installDailyTrigger();
  assert.strictEqual(app.state.triggers.length, 1, 'trigger replaced, not duplicated');
});
test('delete campaign cascades', () => {
  A.apiDeleteCampaign(cid);
  assert.strictEqual(A.db_all_('pages').length, 0);
  assert.strictEqual(A.db_all_('posts').length, 0);
});
test('Sheets dates converted to Date objects are normalised', () => {
  const b = createApp({ now: '2026-12-03 11:00:00' });
  const id = b.ctx.apiSaveCampaign({ name: 'D', platform: 'Zee5', target_per_day: 2, start: '2026-12-01', end: '2026-12-31', owner: 'owner@wldd.in' });
  const sh = b.ss.getSheetByName('campaigns');
  sh.data[1][4] = new Date('2026-11-30T18:30:00Z'); // = 2026-12-01 00:00 IST, as Sheets would return it
  b.ctx.db_resetCache_();
  assert.strictEqual(b.ctx.apiGetCampaign(id).start, '2026-12-01');
});
test('review: wrong-page posts can be rejected and stop counting', () => {
  const b = createApp({ now: '2026-12-03 11:00:00' });
  const C = b.ctx;
  const id = C.apiSaveCampaign({ name: 'R', platform: 'Zee5', target_per_day: 2, start: '2026-12-01', end: '2026-12-31', owner: 'owner@wldd.in' });
  C.apiAddPages(id, 'good.page');
  const t = C.apiGetCampaign(id).pages[0].link.split('t=')[1];
  b.state.user = '';
  let r = C.apiHandlerSubmit(t, 'https://www.instagram.com/good.page/reel/AAA111/');
  assert.ok(r.submit.ok);
  r = C.apiHandlerSubmit(t, 'https://www.instagram.com/p/BBB222/');
  assert.ok(r.submit.ok);
  b.state.user = 'owner@wldd.in';
  let q = C.apiReviewQueue(id);
  assert.strictEqual(q.posts.length, 1, 'username match auto-approved');
  assert.strictEqual(C.apiGetCampaign(id).summary.toReview, 1);
  assert.strictEqual(C.apiGetCampaign(id).pages[0].stats.total, 2);
  C.apiReviewPost(q.posts[0].id, 'rejected', '  Posted from   @other.page  ');
  assert.strictEqual(C.apiGetCampaign(id).pages[0].stats.total, 1, 'rejected stops counting');
  const pid = C.apiGetCampaign(id).pages[0].id;
  assert.strictEqual(C.apiPagePosts(pid).posts.find((x) => x.review === 'rejected').note, 'Posted from @other.page');
  assert.strictEqual(C.apiReviewQueue(id).posts.length, 0);
  b.state.user = '';
  const h = C.apiHandlerGet(t);
  assert.strictEqual(h.stats.rejected, 1);
  assert.ok(h.recent.some((x) => x.review === 'rejected' && x.note === 'Posted from @other.page'));
  b.state.user = 'owner@wldd.in';
  C.apiReviewPost(q.posts[0].id, 'ok', 'ignored');
  assert.strictEqual(C.apiGetCampaign(id).pages[0].stats.total, 2, 'rejected post approved again counts');
  assert.strictEqual(C.apiPagePosts(pid).posts.every((x) => !x.note), true, 'reason cleared on approve');
  C.apiReviewPost(C.apiPagePosts(pid).posts[0].id, 'rejected', 'wrong');
  assert.strictEqual(C.apiGetCampaign(id).pages[0].stats.total, 1, 'approved post can be rejected');
  assert.throws(() => C.apiReviewPost(q.posts[0].id, 'bogus'));
});
test('count_only_approved counts only approved posts', () => {
  const b = createApp({ now: '2026-12-03 11:00:00' });
  const C = b.ctx;
  const id = C.apiSaveCampaign({ name: 'R', platform: 'Zee5', target_per_day: 2, start: '2026-12-01', end: '2026-12-31', owner: 'owner@wldd.in' });
  C.apiAddPages(id, 'good.page');
  const t = C.apiGetCampaign(id).pages[0].link.split('t=')[1];
  b.state.user = '';
  C.apiHandlerSubmit(t, 'https://www.instagram.com/p/CCC333/');
  C.apiHandlerSubmit(t, 'https://www.instagram.com/p/DDD444/');
  b.state.user = 'owner@wldd.in';
  const sh = b.ss.getSheetByName('config');
  const row = sh.data.findIndex((l) => l[0] === 'count_only_approved');
  sh.data[row][1] = 'on';
  C.db_resetCache_();
  assert.strictEqual(C.apiGetCampaign(id).pages[0].stats.total, 0);
  assert.strictEqual(C.apiApproveAll(id), 2);
  assert.strictEqual(C.apiGetCampaign(id).pages[0].stats.total, 2);
});
test('campaign admins: co-admins can run the campaign, only the owner can change admins or delete', () => {
  const b = createApp({ now: '2026-12-03 11:00:00' });
  const C = b.ctx;
  b.state.user = 'boss@wldd.in';
  assert.throws(() => C.apiSaveCampaign({ name: 'X', platform: 'Zee5', target_per_day: 2, start: '2026-12-01', end: '2026-12-31', owner: 'boss@wldd.in', managers: 'not-an-email' }), /not an email/);
  const id = C.apiSaveCampaign({ name: 'M', platform: 'Zee5', target_per_day: 2, start: '2026-12-01', end: '2026-12-31', owner: 'boss@wldd.in', managers: 'Priya@wldd.in, rahul@wldd.in\nboss@wldd.in' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(C.apiGetCampaign(id).managers)), ['priya@wldd.in', 'rahul@wldd.in']);
  b.state.user = 'priya@wldd.in';
  assert.strictEqual(C.apiListCampaigns().length, 1);
  const g = C.apiGetCampaign(id);
  assert.strictEqual(g.isOwner, false);
  C.apiAddPages(id, 'some.page');
  C.apiSaveCampaign({ id, name: 'M2', platform: 'Zee5', target_per_day: 3, start: '2026-12-01', end: '2026-12-31', owner: 'priya@wldd.in', managers: '' });
  const after = C.apiGetCampaign(id);
  assert.strictEqual(after.name, 'M2');
  assert.strictEqual(after.owner, 'boss@wldd.in', 'co-admin cannot take ownership');
  assert.strictEqual(after.managers.length, 2, 'co-admin cannot change admins');
  assert.throws(() => C.apiDeleteCampaign(id), /owner/);
  b.state.user = 'stranger@wldd.in';
  assert.throws(() => C.apiGetCampaign(id), /not yours/);
  b.state.user = 'boss@wldd.in';
  C.apiSaveCampaign({ id, name: 'M2', platform: 'Zee5', target_per_day: 3, start: '2026-12-01', end: '2026-12-31', owner: 'boss@wldd.in', managers: 'rahul@wldd.in' });
  b.state.user = 'priya@wldd.in';
  assert.strictEqual(C.apiListCampaigns().length, 0, 'removed co-admin loses access');
  b.state.user = 'boss@wldd.in';
  assert.ok(C.apiDeleteCampaign(id));
});
test('handler name and phone on pages', () => {
  const b = createApp({ now: '2026-12-03 11:00:00' });
  const C = b.ctx;
  const id = C.apiSaveCampaign({ name: 'H', platform: 'Zee5', target_per_day: 2, start: '2026-12-01', end: '2026-12-31', owner: 'owner@wldd.in' });
  const r = C.apiAddPages(id, '@one.page, Rahul Sharma, 98765 43210\nhttps://www.instagram.com/two.page/, +91 91234-56789, Priya K, 4\n@three, @four 3\nfive.page, Amit, 12ab');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.added)), ['@one.page', '@two.page', '@three', '@four']);
  assert.match(r.errors[0], /five.page.*not a phone/);
  const pg = (u) => C.apiGetCampaign(id).pages.find((p) => p.username === u);
  assert.strictEqual(pg('one.page').handler_name, 'Rahul Sharma');
  assert.strictEqual(pg('one.page').handler_phone, '9876543210');
  assert.strictEqual(pg('two.page').handler_name, 'Priya K');
  assert.strictEqual(pg('two.page').handler_phone, '+919123456789');
  assert.strictEqual(pg('two.page').target_override, '4');
  assert.strictEqual(pg('four').target_override, '3');
  assert.strictEqual(pg('three').handler_name, '');
  C.apiUpdatePage(pg('three').id, { handler_name: '  Neha  ', handler_phone: '99999 88888' });
  assert.strictEqual(pg('three').handler_name, 'Neha');
  assert.throws(() => C.apiUpdatePage(pg('three').id, { handler_phone: 'call me' }), /not a phone/);
  const t3 = pg('three').link.split('t=')[1];
  b.state.user = '';
  assert.strictEqual(C.apiHandlerGet(t3).handler_name, 'Neha');
  assert.strictEqual(C.apiHandlerGet(t3).handler_phone, undefined, 'phone not exposed on handler page');
});
test('several posts at once, for handlers and managers', () => {
  const b = createApp({ now: '2026-12-03 11:00:00' });
  const C = b.ctx;
  const id = C.apiSaveCampaign({ name: 'B', platform: 'Zee5', target_per_day: 3, start: '2026-12-01', end: '2026-12-31', owner: 'owner@wldd.in' });
  C.apiAddPages(id, '@bulk.page\n@other.page');
  const pages = C.apiGetCampaign(id).pages;
  const pg = (u) => pages.find((p) => p.username === u);
  const tok = pg('bulk.page').link.split('t=')[1];
  b.state.user = '';
  let s = C.apiHandlerSubmitMany(tok, 'https://www.instagram.com/reel/BULK1/\nhttps://www.instagram.com/p/BULK2/ , not-a-link\nhttps://www.instagram.com/reel/BULK1/?igsh=x\nhttps://www.instagram.com/someone.else/reel/BULK3/');
  assert.strictEqual(s.batch.saved, 2, JSON.stringify(s.batch));
  assert.strictEqual(s.batch.failed, 2);
  assert.strictEqual(s.batch.already, 1);
  assert.match(s.batch.results[3].error, /Already added for this page/);
  assert.match(s.batch.results[4].error, /@someone\.else/);
  assert.strictEqual(s.stats.todayCount, 2);
  assert.throws(() => C.apiHandlerSubmitMany(tok, Array.from({ length: 31 }, (_, i) => 'https://www.instagram.com/p/X' + i + '/').join('\n')), /Up to 30/);
  b.state.user = 'owner@wldd.in';
  const r = C.apiAddPostsManual(pg('other.page').id, 'https://www.instagram.com/p/BULK2/\nhttps://www.instagram.com/p/BULK4/\nhttps://www.instagram.com/p/BULK5/', '2026-12-02');
  assert.strictEqual(r.saved, 2);
  assert.match(r.results[0].error, /another page/);
  const posts = C.apiPagePosts(pg('other.page').id).posts;
  assert.ok(posts.every((x) => x.date === '2026-12-02' && x.review === 'ok'));
});
test('links copied with Markdown escapes, brackets or quotes are accepted; share links are accepted', () => {
  const ok = (u, code, user) => { const r = ctx.ig_parsePostUrl(u); assert.ok(r.ok, u + ' ' + r.error); assert.strictEqual(r.shortcode, code); if (user !== undefined) assert.strictEqual(r.username, user); };
  ok('https\\://www\\.instagram.com/p/Dg1jCuNzEtv/', 'Dg1jCuNzEtv');
  ok('https\\://www\\.instagram.com/p/Dg2ePYuzdh\\_/', 'Dg2ePYuzdh_');
  ok('https\\://www\\.instagram.com/reel/Dg71aANTpz9/?bqrl=cnd4YmMwN2o3bjZv', 'Dg71aANTpz9');
  ok('https\\://www\\.instagram.com/reel/Dg7l5YZzVjP/?cnvx=MWJ6dGcwa2VvZXF0bA==', 'Dg7l5YZzVjP');
  ok('<https://www.instagram.com/reel/DhA0O7Ozsp-/>', 'DhA0O7Ozsp-');
  ok('[my reel](https://www.instagram.com/some\\_page/reel/DhAOdC6z5fx/)', 'DhAOdC6z5fx', 'some_page');
  ok('"https://www.instagram.com/p/DhAMNnlz_Ix/",', 'DhAMNnlz_Ix');
  const sh = ctx.ig_parsePostUrl('https\\://www\\.instagram.com/share/\\_zixUuI-Y');
  assert.ok(sh.ok && sh.share); assert.strictEqual(sh.url, 'https://www.instagram.com/share/_zixUuI-Y/');
  assert.strictEqual(ctx.ig_parsePostUrl('instagram.com/share/reel/BAYlp7MpoW?igsh=x').url, 'https://www.instagram.com/share/BAYlp7MpoW/');
  assert.strictEqual(ctx.ig_parseProfile('https\\://www\\.instagram.com/foo\\_bar/').username, 'foo_bar');
});
test('share links: counted, waiting for a manager, confirmed by pasting the real link', () => {
  const b = createApp({ now: '2026-12-03 11:00:00' });
  const C = b.ctx;
  const id = C.apiSaveCampaign({ name: 'S', platform: 'Zee5', target_per_day: 3, start: '2026-12-01', end: '2026-12-31', owner: 'owner@wldd.in' });
  C.apiAddPages(id, '@share.page\n@other.page');
  const pages = C.apiGetCampaign(id).pages;
  const pg = (u) => pages.find((p) => p.username === u);
  const tok = pg('share.page').link.split('t=')[1], tok2 = pg('other.page').link.split('t=')[1];
  b.state.user = '';
  let s = C.apiHandlerSubmit(tok, 'https://www.instagram.com/share/BAYlp7MpoW');
  assert.ok(s.submit.ok && s.submit.share);
  assert.match(C.apiHandlerSubmit(tok, 'https://www.instagram.com/share/reel/BAYlp7MpoW/').submit.error, /Already added for this page/);
  C.apiHandlerSubmit(tok, 'https://www.instagram.com/share/BAhMSdwCFi');
  C.apiHandlerSubmit(tok2, 'https://www.instagram.com/reel/Dg7wk6Uz5ez/');
  const batch = C.apiHandlerSubmitMany(tok, 'https://www.instagram.com/share/BAWhV7YeN2\nhttps://www.instagram.com/reel/DgNEWONE01/');
  assert.strictEqual(batch.batch.shared, 1);
  assert.ok(C.apiHandlerGet(tok).recent.some((r) => r.share && r.review === ''));
  b.state.user = 'owner@wldd.in';
  assert.strictEqual(C.apiGetCampaign(id).pages.find((p) => p.username === 'share.page').stats.total, 4, 'share links count meanwhile');
  const q = C.apiReviewQueue(id).posts.filter((x) => x.share);
  assert.strictEqual(q.length, 3);
  const first = q.find((x) => x.post_url.includes('BAYlp7MpoW'));
  assert.match(C.apiResolveSharePost(first.id, 'https://www.instagram.com/share/other1').error, /share link too/);
  assert.match(C.apiResolveSharePost(first.id, 'https://www.instagram.com/someone/reel/DgXXXXXXXX1/').error, /@someone/);
  assert.match(C.apiResolveSharePost(first.id, 'https://www.instagram.com/p/Dg7wk6Uz5ez/').error, /already counted for @other\.page/);
  const ok = C.apiResolveSharePost(first.id, 'https\\://www\\.instagram.com/share.page/reel/DgREAL00001/?igsh=1');
  assert.ok(ok.ok, JSON.stringify(ok)); assert.strictEqual(ok.url, 'https://www.instagram.com/reel/DgREAL00001/');
  const after = C.apiPagePosts(pg('share.page').id).posts.find((x) => x.id === first.id);
  assert.strictEqual(after.review, 'ok'); assert.strictEqual(after.share, false);
  assert.throws(() => C.apiResolveSharePost(first.id, 'https://www.instagram.com/p/DgREAL00002/'), /already has its own link/);
  b.state.user = '';
  assert.match(C.apiHandlerSubmit(tok2, 'https://www.instagram.com/reel/DgREAL00001/').submit.error, /another page/, 'confirmed post now blocks duplicates');
});

test('internal monthly cost per page: totals, cost so far, per post; never shown to handlers', () => {
  const b = createApp({ now: '2026-12-10 11:00:00' });
  const C = b.ctx;
  const id = C.apiSaveCampaign({ name: 'Cost', platform: 'Zee5', target_per_day: 1, start: '2026-12-01', end: '2026-12-30', owner: 'owner@wldd.in' });
  C.apiAddPages(id, '@a.page\n@b.page', '', '', '₹15,000');
  C.apiAddPages(id, '@c.page');
  const pg = (u) => C.apiGetCampaign(id).pages.find((p) => p.username === u);
  assert.strictEqual(pg('a.page').monthly_cost, '15000');
  assert.strictEqual(pg('c.page').cost, null);
  C.apiAddPostsManual(pg('a.page').id, 'https://www.instagram.com/reel/DgCOST00001/\nhttps://www.instagram.com/reel/DgCOST00002/', '2026-12-05');
  const a = pg('a.page').cost;
  assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), { monthly: 15000, toDate: 5000, planned: 15000, perPost: 2500 });
  C.apiUpdatePage(pg('c.page').id, { monthly_cost: 'Rs 9000' });
  assert.strictEqual(pg('c.page').cost.toDate, 3000);
  assert.throws(() => C.apiUpdatePage(pg('c.page').id, { monthly_cost: 'lots' }), /amount in rupees/);
  const tot = C.apiGetCampaign(id).cost;
  assert.strictEqual(tot.monthly, 39000); assert.strictEqual(tot.toDate, 13000); assert.strictEqual(tot.pagesWithCost, 3);
  assert.strictEqual(tot.perPost, 6500);
  C.apiUpdatePage(pg('c.page').id, { monthly_cost: '' });
  assert.strictEqual(C.apiGetCampaign(id).cost.pagesWithCost, 2);
  assert.match(C.apiExportCsv(id).csv, /monthly_cost_inr/);
  const tok = pg('a.page').link.split('t=')[1];
  b.state.user = '';
  const h = C.apiHandlerGet(tok);
  assert.ok(!/monthly|15000|5000|toDate|perPost/.test(JSON.stringify(h)), 'no cost on the handler page');
});
test('handler page gets every post, not just the last 10', () => {
  const b = createApp({ now: '2026-12-20 11:00:00' });
  const C = b.ctx;
  const id = C.apiSaveCampaign({ name: 'Many', platform: 'Zee5', target_per_day: 1, start: '2026-12-01', end: '2026-12-30', owner: 'owner@wldd.in' });
  C.apiAddPages(id, '@many.page');
  const pid = C.apiGetCampaign(id).pages[0].id;
  for (let d = 1; d <= 15; d++) C.apiAddPostsManual(pid, 'https://www.instagram.com/reel/DgMANY' + String(d).padStart(5, '0') + '/', '2026-12-' + String(d).padStart(2, '0'));
  const tok = C.apiGetCampaign(id).pages[0].link.split('t=')[1];
  b.state.user = '';
  const h = C.apiHandlerGet(tok);
  assert.strictEqual(h.posts.length, 15);
  assert.strictEqual(h.recent.length, 10);
  assert.ok(h.posts.every((p) => p.counted));
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);

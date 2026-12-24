/* Tests for the web layer against a real Postgres engine (PGlite): API, accounts, sessions, storage. */
process.env.LOCAL_DB = '';
process.env.CRON_SECRET = 'cs';
const assert = require('assert');
const { Readable } = require('stream');
const handler = require('../lib/handler');
const auth = require('../lib/auth');
const { PgStore } = require('../lib/store');
const { pgliteDb } = require('../lib/db');

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

/** Call /api/rpc. Keeps cookies in `jar` like a browser. */
function call(fn, args, jar = {}, { contentType = 'application/json', method = 'POST' } = {}) {
  const req = Readable.from([JSON.stringify({ fn, args })]);
  Object.assign(req, { method, url: method === 'GET' ? '/api/rpc?fn=' + fn : '/api/rpc', headers: { host: 'cadence.example.com', 'content-type': contentType, cookie: jar.cookie || '' } });
  return new Promise((resolve) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) {
      const sc = this.headers['set-cookie'];
      if (sc) jar.cookie = sc.split(';')[0].endsWith('=') ? '' : sc.split(';')[0];
      resolve({ status: this.statusCode, body: JSON.parse(b), headers: this.headers });
    } };
    handler.rpc(req, res);
  });
}
const freshDb = () => { const s = new PgStore(pgliteDb('')); handler.setStore(s); return s; };
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

test('first sign-up becomes admin without a code; others need the team code', async () => {
  const store = freshDb();
  assert.strictEqual((await call('publicConfig', [], {}, { method: 'GET' })).body.firstUser, true);
  const boss = {};
  let r = await call('signup', [{ name: 'Boss', email: 'Boss@WLDD.in', password: 'longenough' }], boss);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.match(r.headers['set-cookie'], /HttpOnly; SameSite=Lax; Max-Age=\d+; Secure/);
  const b = (await call('apiBootstrap', [], boss)).body.result;
  assert.strictEqual(b.user, 'boss@wldd.in'); assert.strictEqual(b.isAdmin, true); assert.strictEqual(b.name, 'Boss');
  const admin = (await call('apiAccountAdminData', [], boss)).body.result;
  assert.match(admin.teamCode, /^[A-Z2-9]{8}$/);
  // no / wrong code
  assert.strictEqual((await call('signup', [{ name: 'X', email: 'x@wldd.in', password: 'longenough' }])).status, 403);
  assert.strictEqual((await call('signup', [{ name: 'X', email: 'x@wldd.in', password: 'longenough', code: 'NOPE' }])).status, 403);
  // domain restriction
  await call('apiAccountSaveSettings', [{ allowed_domain: '@WLDD.in' }], boss);
  r = await call('signup', [{ name: 'X', email: 'x@gmail.com', password: 'longenough', code: admin.teamCode.toLowerCase() }]);
  assert.strictEqual(r.status, 403); assert.match(r.body.error, /@wldd\.in/);
  const riya = {};
  r = await call('signup', [{ name: 'Riya', email: 'riya@wldd.in', password: 'longenough', code: admin.teamCode.toLowerCase() }], riya);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual((await call('apiBootstrap', [], riya)).body.result.isAdmin, false);
  assert.strictEqual((await call('apiAccountAdminData', [], riya)).status, 403);
  assert.strictEqual((await call('signup', [{ name: 'R', email: 'riya@wldd.in', password: 'longenough', code: admin.teamCode }])).status, 409);
  assert.strictEqual((await store.users()).length, 2);
});

test('login, wrong password, logout, password change kills old sessions', async () => {
  const jar = {};
  assert.strictEqual((await call('login', [{ email: 'riya@wldd.in', password: 'wrongwrong' }], jar)).status, 401);
  assert.strictEqual((await call('login', [{ email: 'nobody@wldd.in', password: 'wrongwrong' }], jar)).status, 401);
  assert.strictEqual((await call('login', [{ email: 'RIYA@wldd.in', password: 'longenough' }], jar)).status, 200);
  const other = { cookie: jar.cookie };
  assert.strictEqual((await call('apiListCampaigns', [], jar)).status, 200);
  assert.strictEqual((await call('apiAccountChangePassword', ['bad', 'newpassword1'], jar)).status, 400);
  assert.strictEqual((await call('apiAccountChangePassword', ['longenough', 'newpassword1'], jar)).status, 200);
  assert.strictEqual((await call('apiListCampaigns', [], jar)).status, 200, 'this browser got a fresh cookie');
  assert.strictEqual((await call('apiListCampaigns', [], other)).status, 401, 'other sessions are signed out');
  await call('logout', [], jar);
  assert.strictEqual((await call('apiListCampaigns', [], jar)).status, 401);
});

test('forged cookies and non-JSON posts are refused; only api* callable', async () => {
  const forged = { cookie: auth.COOKIE + '=' + Buffer.from(JSON.stringify({ email: 'boss@wldd.in', v: 'x', exp: 9e9 })).toString('base64url') + '.AAAA' };
  assert.strictEqual((await call('apiListCampaigns', [], forged)).status, 401);
  const boss = {}; await call('login', [{ email: 'boss@wldd.in', password: 'longenough' }], boss);
  assert.strictEqual((await call('apiListCampaigns', [], boss, { contentType: 'text/plain' })).status, 415);
  assert.strictEqual((await call('sendDailySummary', [], boss)).status, 400);
});

test('campaign flow: handlers need no login, links on site origin, data persists in Postgres', async () => {
  const boss = {}; await call('login', [{ email: 'boss@wldd.in', password: 'longenough' }], boss);
  const id = (await call('apiSaveCampaign', [{ name: 'Show', platform: 'Netflix', target_per_day: 2, start: today, end: today, owner: 'boss@wldd.in' }], boss)).body.result;
  const add = (await call('apiAddPages', [id, '@one\n@two\ninstagram.com/three'], boss)).body.result;
  assert.deepStrictEqual(add.added, ['@one', '@two', '@three']);
  let c = (await call('apiGetCampaign', [id], boss)).body.result;
  assert.match(c.pages[0].link, /^https:\/\/cadence\.example\.com\/h\?t=[a-f0-9]{32}$/);
  const tok = (u) => c.pages.find((p) => p.username === u).link.split('t=')[1];
  let s = (await call('apiHandlerSubmit', [tok('one'), 'https://www.instagram.com/reel/ABCDE12345/?igsh=zz'])).body.result;
  assert.ok(s.submit.ok, s.submit.error); assert.strictEqual(s.stats.todayCount, 1);
  s = (await call('apiHandlerSubmit', [tok('one'), 'instagram.com/reel/ABCDE12345'])).body.result;
  assert.match(s.submit.error, /Already/);
  s = (await call('apiHandlerSubmit', [tok('two'), 'https://www.instagram.com/p/ABCDE12345/'])).body.result;
  assert.strictEqual(s.submit.ok, false, 'cross-page duplicate caught by the database');
  assert.match(s.submit.error, /another page/); assert.strictEqual(s.username, 'two');
  s = (await call('apiHandlerGet', ['0'.repeat(32)])).body.result;
  assert.strictEqual(s.ok, false);
  // updates and deletes
  const two = c.pages.find((p) => p.username === 'two');
  await call('apiUpdatePage', [two.id, { status: 'paused', target_override: '4' }], boss);
  await call('apiRemovePage', [c.pages.find((p) => p.username === 'three').id, true], boss);
  const link = (await call('apiRegenerateLink', [c.pages.find((p) => p.username === 'one').id], boss)).body.result;
  assert.strictEqual((await call('apiHandlerGet', [tok('one')])).body.result.ok, false, 'old link dead');
  assert.strictEqual((await call('apiHandlerGet', [link.split('t=')[1]])).body.result.ok, true);
  c = (await call('apiGetCampaign', [id], boss)).body.result;
  assert.deepStrictEqual(c.pages.map((p) => p.username).sort(), ['one', 'two']);
  const p2 = c.pages.find((p) => p.username === 'two');
  assert.strictEqual(p2.status, 'paused'); assert.strictEqual(p2.target_override, '4');
  assert.strictEqual(c.summary.totalPosts, 1);
  // visibility
  const riya = {}; await call('login', [{ email: 'riya@wldd.in', password: 'newpassword1' }], riya);
  assert.strictEqual((await call('apiListCampaigns', [], riya)).body.result.length, 0);
  assert.strictEqual((await call('apiGetCampaign', [id], riya)).status, 400);
  // CSV
  const csv = (await call('apiExportCsv', [id, 'posts'], boss)).body.result;
  assert.match(csv.csv, /ABCDE12345/);
  // cascade delete
  await call('apiDeleteCampaign', [id], boss);
  assert.strictEqual((await call('apiListCampaigns', [], boss)).body.result.length, 0);
  const snap = await handler.getStore().load();
  assert.strictEqual(snap.pages.length + snap.posts.length, 0);
});

test('admin team management', async () => {
  const boss = {}; await call('login', [{ email: 'boss@wldd.in', password: 'longenough' }], boss);
  const temp = (await call('apiAccountResetPassword', ['riya@wldd.in'], boss)).body.result;
  assert.match(temp, /^\w{4}-\w{4}-\w{4}$/);
  assert.strictEqual((await call('login', [{ email: 'riya@wldd.in', password: temp }])).status, 200);
  await call('apiAccountSetAdmin', ['riya@wldd.in', true], boss);
  const riya = {}; await call('login', [{ email: 'riya@wldd.in', password: temp }], riya);
  assert.strictEqual((await call('apiBootstrap', [], riya)).body.result.isAdmin, true);
  assert.strictEqual((await call('apiAccountRemoveUser', ['boss@wldd.in'], boss)).status, 400, 'cannot remove self');
  const oldCode = (await call('apiAccountAdminData', [], boss)).body.result.teamCode;
  await call('apiAccountRegenerateCode', [], boss);
  assert.notStrictEqual((await call('apiAccountAdminData', [], boss)).body.result.teamCode, oldCode);
  assert.strictEqual((await call('apiAccountSaveSettings', [{ whatsapp_webhook_url: 'http://x' }], boss)).status, 400);
  await call('apiAccountRemoveUser', ['riya@wldd.in'], boss);
  assert.strictEqual((await call('apiListCampaigns', [], riya)).status, 401, 'removed user is signed out');
});

test('daily summary via cron (secret required)', async () => {
  const boss = {}; await call('login', [{ email: 'boss@wldd.in', password: 'longenough' }], boss);
  await call('apiSaveCampaign', [{ name: 'Cron show', platform: 'Zee5', target_per_day: 3, start: today, end: today, owner: 'boss@wldd.in' }], boss);
  const go = (h) => new Promise((resolve) => handler.cron({ headers: h }, { end(b) { resolve({ status: this.statusCode, b }); } }));
  assert.strictEqual((await go({})).status, 401);
  const r = await go({ authorization: 'Bearer cs' });
  assert.strictEqual(r.status, 200); assert.strictEqual(JSON.parse(r.b).sent, 1);
});

test('schema setup is idempotent (cold starts)', async () => {
  const s = handler.getStore();
  s.ready = null; await s.ensureSetup(); await s.ensureSetup();
  const cfg = (await s.load()).config.map((r) => r.key);
  assert.ok(cfg.includes('platforms') && cfg.includes('team_code'));
});

test('Excel export: summary, all posts and a formatted tab per page; platforms renamed to JioHotstar', async () => {
  const s = freshDb();
  const boss = {};
  await call('signup', [{ name: 'Boss', email: 'boss@wldd.in', password: 'longenough' }], boss);
  // An older database still lists Hotstar and JioCinema and has a Hotstar campaign.
  await s.db.query("UPDATE config SET value = 'Hotstar,Netflix,JioCinema,Zee5' WHERE key = 'platforms'");
  const id = (await call('apiSaveCampaign', [{ name: 'Old one', platform: 'Hotstar', target_per_day: 2, start: today, end: today, owner: 'boss@wldd.in' }], boss)).body.result;
  s.ready = null; await s.ensureSetup();
  assert.deepStrictEqual((await call('apiBootstrap', [], boss)).body.result.platforms, ['JioHotstar', 'Netflix', 'Zee5']);
  assert.strictEqual((await call('apiGetCampaign', [id], boss)).body.result.platform, 'JioHotstar');

  await call('apiAddPages', [id, '@page.one, Rahul, 9876543210\n@page.two'], boss);
  const pages = (await call('apiGetCampaign', [id], boss)).body.result.pages;
  const tok = pages.find((p) => p.username === 'page.one').link.split('t=')[1];
  await call('apiHandlerSubmit', [tok, 'https://www.instagram.com/reel/XLSX111/']);
  await call('apiHandlerSubmit', [tok, 'https://www.instagram.com/page.one/p/XLSX222/']);
  const r = await call('apiExportXlsx', [id], boss);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.result.filename, /^Old-one-posts-\d{4}-\d{2}-\d{2}\.xlsx$/);
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(r.body.result.base64, 'base64'));
  assert.deepStrictEqual(wb.worksheets.map((w) => w.name), ['Summary', 'All posts', '@page.two', '@page.one'], JSON.stringify(wb.worksheets.map((w) => w.name)));
  const one = wb.getWorksheet('@page.one');
  const vals = [];
  one.eachRow((row) => vals.push(row.values.slice(1).map((v) => (v && v.text) || v)));
  assert.ok(vals.some((v) => v.includes('/reel/XLSX111/') && v.includes('To review')), JSON.stringify(vals));
  assert.ok(vals.some((v) => v.includes('/p/XLSX222/') && v.includes('Approved')));
  assert.strictEqual(one.views[0].state, 'frozen');
  const plainR = await call('apiExportXlsx', [id, 'plain'], boss);
  assert.match(plainR.body.result.filename, /-all-posts-plain-/);
  const pw = new ExcelJS.Workbook();
  await pw.xlsx.load(Buffer.from(plainR.body.result.base64, 'base64'));
  assert.deepStrictEqual(pw.worksheets.map((w) => w.name), ['All posts', '@page.two', '@page.one']);
  assert.deepStrictEqual(pw.getWorksheet('@page.one').getRow(1).values.slice(1), ['campaign', 'platform', 'page', 'handler', 'date', 'time_ist', 'post_url', 'type', 'review', 'rejection_reason']);
  assert.strictEqual(pw.getWorksheet('@page.one').rowCount, 3);
  assert.strictEqual(pw.getWorksheet('All posts').rowCount, 3);
  // Other people's campaigns stay private.
  const outsider = {};
  const code = (await call('apiAccountAdminData', [], boss)).body.result.teamCode;
  await call('signup', [{ name: 'O', email: 'o@wldd.in', password: 'longenough', code }], outsider);
  assert.notStrictEqual((await call('apiExportXlsx', [id], outsider)).status, 200);
});

test('batch submit: a post already counted in another campaign is refused, the rest are saved', async () => {
  freshDb();
  const boss = {};
  await call('signup', [{ name: 'Boss', email: 'boss@wldd.in', password: 'longenough' }], boss);
  const mk = async (name) => (await call('apiSaveCampaign', [{ name, platform: 'Netflix', target_per_day: 3, start: today, end: today, owner: 'boss@wldd.in' }], boss)).body.result;
  const c1 = await mk('One'), c2 = await mk('Two');
  await call('apiAddPages', [c1, '@first.page'], boss);
  await call('apiAddPages', [c2, '@second.page'], boss);
  const tok = async (c) => (await call('apiGetCampaign', [c], boss)).body.result.pages[0].link.split('t=')[1];
  const t1 = await tok(c1), t2 = await tok(c2);
  await call('apiHandlerSubmit', [t1, 'https://www.instagram.com/reel/TAKEN1/']);
  const r = await call('apiHandlerSubmitMany', [t2, 'https://www.instagram.com/reel/NEWONE/\nhttps://www.instagram.com/p/TAKEN1/\nhttps://www.instagram.com/reel/NEWTWO/']);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const b = r.body.result.batch;
  assert.strictEqual(b.saved, 2, JSON.stringify(b));
  assert.match(b.results[1].error, /another page/);
  assert.strictEqual(r.body.result.stats.todayCount, 2);
  // Plain batch without conflicts takes the fast path.
  const r2 = await call('apiHandlerSubmitMany', [t1, 'https://www.instagram.com/reel/FAST1/ https://www.instagram.com/reel/FAST2/']);
  assert.strictEqual(r2.body.result.batch.saved, 2);
});

test('share links: unique across campaigns in the database; confirm swaps in the real link', async () => {
  freshDb();
  const boss = {};
  await call('signup', [{ name: 'Boss', email: 'boss@wldd.in', password: 'longenough' }], boss);
  const mk = async (name) => (await call('apiSaveCampaign', [{ name, platform: 'Netflix', target_per_day: 3, start: today, end: today, owner: 'boss@wldd.in' }], boss)).body.result;
  const c1 = await mk('One'), c2 = await mk('Two');
  await call('apiAddPages', [c1, '@first.page'], boss);
  await call('apiAddPages', [c2, '@second.page'], boss);
  const tok = async (c) => (await call('apiGetCampaign', [c], boss)).body.result.pages[0].link.split('t=')[1];
  const t1 = await tok(c1), t2 = await tok(c2);
  assert.ok((await call('apiHandlerSubmit', [t1, 'https://www.instagram.com/share/BAYlp7MpoW'])).body.result.submit.share);
  const dup = await call('apiHandlerSubmit', [t2, 'https://www.instagram.com/share/reel/BAYlp7MpoW/']);
  assert.ok(dup.body.result, JSON.stringify(dup.body));
  assert.match(dup.body.result.submit.error, /another page/);
  const b = (await call('apiHandlerSubmitMany', [t2, 'https://www.instagram.com/share/BAYlp7MpoW\nhttps://www.instagram.com/share/BAhMSdwCFi'])).body.result.batch;
  assert.strictEqual(b.saved, 1); assert.strictEqual(b.shared, 1);
  const q = (await call('apiReviewQueue', [c1], boss)).body.result.posts;
  assert.ok(q[0].share);
  const r = await call('apiResolveSharePost', [q[0].id, 'https://www.instagram.com/reel/DgREALCODE1/'], boss);
  assert.strictEqual(r.body.result.ok, true, JSON.stringify(r.body));
  const posts = (await call('apiPagePosts', [(await call('apiGetCampaign', [c1], boss)).body.result.pages[0].id], boss)).body.result.posts;
  assert.strictEqual(posts[0].post_url, 'https://www.instagram.com/reel/DgREALCODE1/');
  assert.match((await call('apiHandlerSubmit', [t2, 'https://www.instagram.com/p/DgREALCODE1/'])).body.result.submit.error, /another page/);
});

test('test copies (Vercel preview) only use the test database, never the live one', async () => {
  const { connectionString } = require('../lib/db');
  const keep = { ...process.env };
  try {
    Object.assign(process.env, { DATABASE_URL: 'postgres://live', POSTGRES_URL: 'postgres://live2' });
    delete process.env.TEST_DATABASE_URL; delete process.env.TEST_POSTGRES_URL;
    process.env.VERCEL_ENV = 'production';
    assert.strictEqual(connectionString(), 'postgres://live');
    process.env.VERCEL_ENV = 'preview';
    assert.strictEqual(connectionString(), '', 'no fallback to the live database');
    process.env.TEST_DATABASE_URL = 'postgres://test';
    assert.strictEqual(connectionString(), 'postgres://test');
  } finally {
    for (const k of ['DATABASE_URL', 'POSTGRES_URL', 'TEST_DATABASE_URL', 'TEST_POSTGRES_URL', 'VERCEL_ENV']) {
      if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k];
    }
  }
});

test('handler links use the wldd address, also when the old wltd address is used', async () => {
  const req = (host) => ({ headers: { host, 'x-forwarded-proto': 'https' } });
  assert.strictEqual(handler.linkBase(req('wltd-cadence-tracker.vercel.app')), 'https://wldd-satellites-tracker.vercel.app');
  assert.strictEqual(handler.linkBase(req('wltd-cadence-tracker-wldd3.vercel.app')), 'https://wldd-satellites-tracker.vercel.app');
  assert.strictEqual(handler.linkBase(req('wldd-satellites-tracker.vercel.app')), 'https://wldd-satellites-tracker.vercel.app');
  assert.strictEqual(handler.linkBase(req('wldd-satellites-test.vercel.app')), 'https://wldd-satellites-test.vercel.app', 'test copies keep their own address');
  assert.strictEqual(handler.linkBase({ headers: { host: 'localhost:3000' } }), 'http://localhost:3000');
});

test('forgot password: emailed code sets a new password; limits, expiry, single use, no account leaks', async () => {
  const s = freshDb();
  const keep = { ...process.env }, realFetch = global.fetch, mails = [];
  global.fetch = async (url, o) => { assert.strictEqual(url, 'https://api.resend.com/emails'); mails.push(JSON.parse(o.body)); return { ok: true }; };
  const ask = (email) => call('requestPasswordCode', [{ email }]);
  const use = (code, password = 'brandnewpass', jar = {}) => call('resetWithCode', [{ email: 'Boss@wldd.in', code, password }], jar);
  const lastCode = () => mails[mails.length - 1].text.match(/\d{6}/)[0];
  const wrong = (c) => String((+c + 1) % 1000000).padStart(6, '0');
  const later = (t) => s.db.query("UPDATE password_codes SET sent_at = sent_at - $1::interval, window_start = window_start - $1::interval, expires_at = expires_at - $1::interval", [t]);
  try {
    const old = {};
    await call('signup', [{ name: 'Boss', email: 'boss@wldd.in', password: 'longenough' }], old);
    delete process.env.RESEND_API_KEY; delete process.env.MAIL_FROM;
    assert.strictEqual((await call('publicConfig', [], {}, { method: 'GET' })).body.reset, false);
    assert.strictEqual((await ask('boss@wldd.in')).status, 400, 'off until email is set up');
    Object.assign(process.env, { RESEND_API_KEY: 'k', MAIL_FROM: 'T <t@wldd.in>' });
    assert.strictEqual((await call('publicConfig', [], {}, { method: 'GET' })).body.reset, true);

    const known = await ask('BOSS@wldd.in'), unknown = await ask('nobody@wldd.in');
    assert.deepStrictEqual(known.body, { result: { sent: true } }); assert.deepStrictEqual(unknown.body, known.body);
    assert.strictEqual(mails.length, 1); assert.deepStrictEqual(mails[0].to, ['boss@wldd.in']);
    assert.ok(!mails[0].subject.match(/\d/));
    const stored = (await s.db.query('SELECT code_hash FROM password_codes')).rows[0].code_hash;
    assert.ok(!stored.includes(lastCode()), 'only a hash is stored');
    assert.deepStrictEqual((await ask('boss@wldd.in')).body, known.body); assert.strictEqual(mails.length, 1, 'one a minute');

    let c = lastCode();
    assert.strictEqual((await use(c, 'short')).status, 400);
    assert.strictEqual((await use(wrong(c))).status, 400);
    const jar = {};
    assert.strictEqual((await use(c, 'brandnewpass', jar)).status, 200);
    assert.strictEqual((await call('apiListCampaigns', [], jar)).status, 200, 'signed in');
    assert.strictEqual((await call('apiListCampaigns', [], old)).status, 401, 'old sessions are signed out');
    assert.strictEqual((await call('login', [{ email: 'boss@wldd.in', password: 'longenough' }])).status, 401);
    assert.strictEqual((await use(c)).status, 400, 'single use');

    await later('2 minutes'); await ask('boss@wldd.in'); c = lastCode();
    for (let i = 0; i < 5; i++) assert.strictEqual((await use(wrong(c))).status, 400);
    assert.strictEqual((await use(c)).status, 400, 'locked after 5 wrong tries');

    await later('2 minutes'); await ask('boss@wldd.in'); c = lastCode(); await later('11 minutes');
    assert.strictEqual((await use(c)).status, 400, 'expired');

    await ask('boss@wldd.in'); c = lastCode();
    await call('apiAccountChangePassword', ['brandnewpass', 'changedagain'], jar);
    assert.strictEqual((await use(c)).status, 400, 'a password change cancels the code');

    await later('2 minutes'); await ask('boss@wldd.in'); assert.strictEqual(mails.length, 5);
    await later('2 minutes'); await ask('boss@wldd.in'); assert.strictEqual(mails.length, 5, 'five an hour');
    await later('1 hour'); await ask('boss@wldd.in'); assert.strictEqual(mails.length, 6);
    assert.strictEqual((await use(lastCode())).status, 200);

    // Only test copies without email show a code, and only for the demo account.
    delete process.env.RESEND_API_KEY; await later('2 hours');
    await s.createUser('owner@wldd.in', 'Demo', auth.hashPassword('demo-password'));
    process.env.VERCEL_ENV = 'production';
    assert.strictEqual((await ask('owner@wldd.in')).status, 400);
    process.env.VERCEL_ENV = 'preview';
    assert.deepStrictEqual((await ask('boss@wldd.in')).body, { result: { sent: true } });
    assert.match((await ask('owner@wldd.in')).body.result.demoCode, /^\d{6}$/);
  } finally {
    global.fetch = realFetch;
    for (const k of ['RESEND_API_KEY', 'MAIL_FROM', 'VERCEL_ENV']) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
  }
});

(async () => {
  const quiet = console.log; console.log = (...a) => { if (!/mail skipped/.test(a[0])) quiet(...a); };
  for (const [name, fn] of tests) {
    try { await fn(); passed++; quiet('  ✓ ' + name); }
    catch (e) { console.error('  ✗ ' + name + '\n    ' + String(e.stack).split('\n').slice(0, 5).join('\n    ')); process.exitCode = 1; }
  }
  quiet(`\nWeb layer (Postgres): ${passed}/${tests.length} passed`);
  process.exit(process.exitCode || 0);
})();

/* Tests for the Vercel layer: API endpoint, sessions, and the Google Sheets store (against a fake Sheets API). */
process.env.SESSION_SECRET = 'test-secret-0123456789abcdef';
process.env.ADMINS = 'boss@wltd.in';
const assert = require('assert');
const { Readable } = require('stream');
const handler = require('../lib/handler');
const auth = require('../lib/auth');
const { MemoryStore, SheetsStore, fromSerial } = require('../lib/store');

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function call(fn, args, { cookie, contentType = 'application/json', method = 'POST' } = {}) {
  const req = Readable.from([JSON.stringify({ fn, args })]);
  Object.assign(req, { method, url: '/api/rpc', headers: { host: 'cadence.example.com', 'content-type': contentType, cookie: cookie || '' } });
  return new Promise((resolve) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { resolve({ status: this.statusCode, body: JSON.parse(b), headers: this.headers }); } };
    handler.rpc(req, res);
  });
}
const cookieFor = (email) => auth.COOKIE + '=' + encodeURIComponent(auth.sign({ email, exp: Date.now() / 1000 + 60 }));

// ------------------------------------------------------------ fake Sheets API
function fakeSheets() {
  const sheets = { Sheet1: [] };
  let nextId = 1;
  const ids = { Sheet1: 0 };
  const calls = [];
  const range = (r) => { const [t, a] = decodeURIComponent(r).split('!'); return { t, a }; };
  const json = (o, status = 200) => ({ ok: status < 300, status, text: async () => JSON.stringify(o) });
  const colIdx = (s) => s.split('').reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
  async function fetch(url, opts) {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/v4\/spreadsheets\/[^/:]+/, '');
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push(opts.method + ' ' + p);
    assert.match(opts.headers.authorization, /^Bearer tok$/);
    if (p === '' && opts.method === 'GET') return json({ sheets: Object.keys(sheets).map((t) => ({ properties: { title: t, sheetId: ids[t] } })) });
    if (p === ':batchUpdate') {
      for (const r of body.requests) {
        if (r.addSheet) { const t = r.addSheet.properties.title; sheets[t] = []; ids[t] = nextId++; }
        if (r.deleteSheet) { const t = Object.keys(ids).find((k) => ids[k] === r.deleteSheet.sheetId); delete sheets[t]; delete ids[t]; }
        if (r.deleteDimension) {
          const t = Object.keys(ids).find((k) => ids[k] === r.deleteDimension.range.sheetId);
          sheets[t].splice(r.deleteDimension.range.startIndex, 1);
        }
      }
      return json({});
    }
    if (p === '/values:batchGet') {
      return json({ valueRanges: u.searchParams.getAll('ranges').map((r) => {
        const { t, a } = range(r);
        const rows = sheets[t] || [];
        return { values: a === '1:1' ? rows.slice(0, 1) : rows.map((l) => l.map((v) => (/^\d+$/.test(v) && u.searchParams.get('valueRenderOption') === 'UNFORMATTED_VALUE' ? Number(v) : v))) };
      }) });
    }
    if (p === '/values:batchUpdate') {
      for (const d of body.data) {
        const { t, a } = range(d.range);
        const col = colIdx(a.replace(/\d+/, '')) - 1;
        sheets[t][0] = sheets[t][0] || [];
        d.values[0].forEach((v, i) => { sheets[t][0][col + i] = v; });
      }
      return json({});
    }
    let m = p.match(/^\/values\/(.+):append$/);
    if (m) { const { t } = range(m[1]); sheets[t].push(...body.values.map((r) => r.map(String))); return json({}); }
    m = p.match(/^\/values\/(.+)$/);
    if (m && opts.method === 'GET') {
      const { t, a } = range(m[1]);
      if (!sheets[t]) return json({ error: { message: 'Unable to parse range' } }, 400);
      if (/^[A-Z]+:[A-Z]+$/.test(a)) { const c = colIdx(a.split(':')[0]) - 1; return json({ values: sheets[t].map((l) => [l[c]]) }); }
      return json({ values: sheets[t].length ? sheets[t] : undefined });
    }
    if (m && opts.method === 'PUT') {
      const { t, a } = range(m[1]);
      const row = +a.match(/\d+/)[0];
      sheets[t][row - 1] = body.values[0].map(String);
      return json({});
    }
    throw new Error('fake sheets: unhandled ' + opts.method + ' ' + p);
  }
  return { sheets, fetch, calls };
}

// ------------------------------------------------------------------- tests
test('handlers need no login; managers do', async () => {
  handler.setStore(new MemoryStore());
  let r = await call('apiListCampaigns', []);
  assert.strictEqual(r.status, 401);
  r = await call('apiListCampaigns', [], { cookie: cookieFor('boss@wltd.in') });
  assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.body.result, []);
  r = await call('apiHandlerGet', ['0'.repeat(32)]);
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.result.ok, false);
});
test('forged / expired sessions and non-JSON posts are refused', async () => {
  const forged = auth.COOKIE + '=' + Buffer.from(JSON.stringify({ email: 'boss@wltd.in', exp: 9e9 })).toString('base64url') + '.AAAA';
  assert.strictEqual((await call('apiListCampaigns', [], { cookie: forged })).status, 401);
  const expired = auth.COOKIE + '=' + encodeURIComponent(auth.sign({ email: 'boss@wltd.in', exp: 1 }));
  assert.strictEqual((await call('apiListCampaigns', [], { cookie: expired })).status, 401);
  assert.strictEqual((await call('apiListCampaigns', [], { cookie: cookieFor('boss@wltd.in'), contentType: 'text/plain' })).status, 415);
  assert.strictEqual((await call('setup', [], { cookie: cookieFor('boss@wltd.in') })).status, 400, 'only api* functions are callable');
});
test('full flow over the API with links on the site origin', async () => {
  const boss = { cookie: cookieFor('boss@wltd.in') };
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const id = (await call('apiSaveCampaign', [{ name: 'Show', platform: 'Netflix', target_per_day: 2, start: today, end: today, owner: 'boss@wltd.in' }], boss)).body.result;
  await call('apiAddPages', [id, '@one\n@two'], boss);
  const c = (await call('apiGetCampaign', [id], boss)).body.result;
  assert.strictEqual(c.pages.length, 2);
  assert.match(c.pages[0].link, /^https:\/\/cadence\.example\.com\/h\?t=[a-f0-9]{32}$/);
  const token = c.pages[0].link.split('t=')[1];
  const s = (await call('apiHandlerSubmit', [token, 'https://www.instagram.com/reel/ABCDE12345/'])).body.result;
  assert.ok(s.submit.ok, s.submit.error); assert.strictEqual(s.stats.todayCount, 1);
  const dup = (await call('apiHandlerSubmit', [token, 'instagram.com/reel/ABCDE12345'])).body.result;
  assert.match(dup.submit.error, /Already/);
  // other managers can't see it; the admin from ADMINS env can
  assert.strictEqual((await call('apiListCampaigns', [], { cookie: cookieFor('x@wltd.in') })).body.result.length, 0);
  assert.strictEqual((await call('apiBootstrap', [], boss)).body.result.isAdmin, true);
  const r = await call('apiDeleteCampaign', [id], boss);
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await call('apiListCampaigns', [], boss)).body.result.length, 0);
});
test('session cookie set by login is Secure + HttpOnly on https', async () => {
  const c = auth.sessionCookie('a@b.co', true);
  assert.match(c, /HttpOnly/); assert.match(c, /Secure/); assert.match(c, /SameSite=Lax/);
  assert.strictEqual(auth.verify(decodeURIComponent(c.split(';')[0].split('=')[1])).email, 'a@b.co');
});

test('Google Sheets store: setup, insert, update, delete round-trip', async () => {
  const fake = fakeSheets();
  const store = new SheetsStore({ spreadsheetId: 'abc', getToken: async () => 'tok', fetchImpl: fake.fetch });
  handler.setStore(store);
  const boss = { cookie: cookieFor('boss@wltd.in') };
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const id = (await call('apiSaveCampaign', [{ name: 'Sheet test', platform: 'Zee5', target_per_day: 3, start: today, end: today, owner: 'boss@wltd.in' }], boss)).body.result;
  assert.ok(id, 'created');
  assert.deepStrictEqual(Object.keys(fake.sheets).sort(), ['campaigns', 'config', 'pages', 'posts'], 'tabs created, blank Sheet1 removed');
  assert.deepStrictEqual(fake.sheets.pages[0], ['id', 'campaign_id', 'username', 'profile_url', 'target_override', 'token', 'status', 'created_at', 'start']);
  assert.ok(fake.sheets.config.some((r) => r[0] === 'verify_username'));
  await call('apiAddPages', [id, 'aa\nbb\ncc'], boss);
  let c = (await call('apiGetCampaign', [id], boss)).body.result;
  assert.strictEqual(c.pages.length, 3);
  assert.strictEqual(c.target_per_day, 3, 'numbers read back as numbers are fine');
  const bb = c.pages.find((p) => p.username === 'bb');
  await call('apiUpdatePage', [bb.id, { status: 'paused', target_override: '4' }], boss);
  await call('apiRemovePage', [c.pages.find((p) => p.username === 'aa').id, true], boss);
  c = (await call('apiGetCampaign', [id], boss)).body.result;
  assert.deepStrictEqual(c.pages.map((p) => p.username).sort(), ['bb', 'cc']);
  const b2 = c.pages.find((p) => p.username === 'bb');
  assert.strictEqual(b2.status, 'paused'); assert.strictEqual(b2.target_override, '4');
  const s = (await call('apiHandlerSubmit', [c.pages.find((p) => p.username === 'cc').link.split('t=')[1], 'https://www.instagram.com/p/QWERTY123/'])).body.result;
  assert.ok(s.submit.ok, s.submit.error);
  assert.strictEqual(fake.sheets.posts.length, 2);
  // A second cold start sees everything and doesn't redo setup.
  const store2 = new SheetsStore({ spreadsheetId: 'abc', getToken: async () => 'tok', fetchImpl: fake.fetch });
  const snap = await store2.load();
  assert.strictEqual(snap.pages.length, 2); assert.strictEqual(snap.posts[0].post_url, 'https://www.instagram.com/p/QWERTY123/');
});
test('dates typed into the Sheet by hand (serial numbers) are understood', () => {
  assert.strictEqual(fromSerial(46357, false), '2026-12-01');
  assert.strictEqual(fromSerial(46357.5, true), '2026-12-01 12:00:00');
});
test('sheet id can be a full URL', () => {
  assert.strictEqual(handler.extractId('https://docs.google.com/spreadsheets/d/1AbC_d-9/edit#gid=0'), '1AbC_d-9');
});
test('cron needs the secret', async () => {
  process.env.CRON_SECRET = 'cs';
  handler.setStore(new MemoryStore());
  const go = (h) => new Promise((resolve) => handler.cron({ headers: h }, { end(b) { resolve({ status: this.statusCode, b }); } }));
  assert.strictEqual((await go({})).status, 401);
  assert.strictEqual((await go({ authorization: 'Bearer cs' })).status, 200);
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { console.error('  ✗ ' + name + '\n    ' + String(e.stack).split('\n').slice(0, 5).join('\n    ')); process.exitCode = 1; }
  }
  console.log(`\nVercel layer: ${passed}/${tests.length} passed`);
})();

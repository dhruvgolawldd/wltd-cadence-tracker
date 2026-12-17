/**
 * Local preview with demo data. No database install needed (uses PGlite).
 *   npm run dev → http://localhost:3000   sign in: owner@wldd.in / demo-password
 * Set EMPTY=1 to start with an empty database (first sign-up becomes admin).
 */
process.env.LOCAL_DB = process.env.LOCAL_DB || '';
process.env.CRON_SECRET = process.env.CRON_SECRET || 'local';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { rpc, cron, getStore } = require('../lib/handler');
const { createRuntime } = require('../lib/runtime');
const auth = require('../lib/auth');
const { seed } = require('./seed');

const PORT = +process.env.PORT || 3000;
const PUB = path.join(__dirname, '..', 'public');

async function seedStore() {
  const store = getStore();
  await store.ensureSetup();
  if (process.env.EMPTY || (await store.countUsers()) > 0) return;
  await store.createUser('owner@wldd.in', 'Demo Owner', auth.hashPassword('demo-password'));
  await store.setConfig({ team_code: 'DEMO2026' });
  const rt = createRuntime(await store.load(), { email: 'owner@wldd.in', admins: 'owner@wldd.in' });
  seed(rt.ctx);
  await store.apply(rt.effects.ops);
}

seedStore().then(() => {
  http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/rpc') return rpc(req, res);
    if (url.pathname === '/api/cron') return cron(req, res);
    const file = url.pathname === '/' ? 'index.html' : url.pathname === '/h' ? 'handler.html' : url.pathname.slice(1);
    const p = path.join(PUB, path.normalize(file));
    if (!p.startsWith(PUB) || !fs.existsSync(p)) { res.statusCode = 404; return res.end('not found'); }
    res.setHeader('content-type', p.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream');
    fs.createReadStream(p).pipe(res);
  }).listen(PORT, async () => {
    console.log('Dashboard: http://localhost:' + PORT + (process.env.EMPTY ? '  (empty database)' : '  sign in: owner@wldd.in / demo-password  (team code DEMO2026)'));
    const snap = await getStore().load();
    snap.pages.slice(0, 3).forEach((p) => console.log('Handler @' + p.username + ': http://localhost:' + PORT + '/h?t=' + p.token));
  });
}).catch((e) => { console.error(e); process.exit(1); });

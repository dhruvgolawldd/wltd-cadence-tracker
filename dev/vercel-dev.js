/**
 * Local preview of the Vercel site with demo data (no Google needed).
 *   npm run dev → http://localhost:3000
 * Uses an in-memory store and signs you in as DEV_USER (default owner@wltd.in).
 */
process.env.STORE = 'memory';
process.env.DEV_USER = process.env.DEV_USER === undefined ? 'owner@wltd.in' : process.env.DEV_USER;
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'local-dev-secret-not-for-production';
process.env.ADMINS = process.env.ADMINS || 'owner@wltd.in';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { rpc, getStore } = require('../lib/handler');
const { createRuntime } = require('../lib/runtime');
const { seed } = require('./seed');

const PORT = +process.env.PORT || 3000;
const PUB = path.join(__dirname, '..', 'public');

async function seedStore() {
  const store = getStore();
  const rt = createRuntime(await store.load(), { email: 'owner@wltd.in', admins: process.env.ADMINS });
  seed(rt.ctx);
  await store.apply(rt.effects.ops);
}

seedStore().then(() => {
  http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/rpc') return rpc(req, res);
    const file = url.pathname === '/' ? 'index.html' : url.pathname === '/h' ? 'handler.html' : url.pathname.slice(1);
    const p = path.join(PUB, path.normalize(file));
    if (!p.startsWith(PUB) || !fs.existsSync(p)) { res.statusCode = 404; return res.end('not found'); }
    res.setHeader('content-type', p.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream');
    fs.createReadStream(p).pipe(res);
  }).listen(PORT, async () => {
    console.log('Dashboard: http://localhost:' + PORT + '  (signed in as ' + (process.env.DEV_USER || 'nobody') + ')');
    const snap = await getStore().load();
    snap.pages.slice(0, 3).forEach((p) => console.log('Handler @' + p.username + ': http://localhost:' + PORT + '/h?t=' + p.token));
  });
});

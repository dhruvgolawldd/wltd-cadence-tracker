/** Request handling shared by api/rpc.js, api/cron.js and the local dev server. */
const { createRuntime, callApi } = require('./runtime');
const { MemoryStore, SheetsStore } = require('./store');
const auth = require('./auth');

let STORE = null;

/** Store from env: Google Sheets in production, memory when STORE=memory (local only). */
function getStore() {
  if (STORE) return STORE;
  if (process.env.STORE === 'memory') { STORE = new MemoryStore(); return STORE; }
  const id = process.env.GOOGLE_SHEET_ID;
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const key = (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  if (!id || !email || !key) throw new Error('Server not configured: set GOOGLE_SHEET_ID, GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_PRIVATE_KEY. See README.');
  const { JWT } = require('google-auth-library');
  const jwt = new JWT({ email, key, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  STORE = new SheetsStore({ spreadsheetId: extractId(id), getToken: async () => (await jwt.getAccessToken()).token });
  return STORE;
}
function setStore(s) { STORE = s; }

/** Accept a bare id or a full Google Sheets URL. */
function extractId(s) {
  const m = String(s).match(/\/d\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : String(s).trim();
}

function origin(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  const proto = (req.headers['x-forwarded-proto'] || (local ? 'http' : 'https')).split(',')[0];
  return proto + '://' + host;
}

function envOpts() {
  return { admins: process.env.ADMINS || '', allowedDomain: process.env.ALLOWED_DOMAIN || '' };
}

/** Run one API function against a fresh snapshot, then persist its writes. */
async function run(fn, args, opts) {
  const store = getStore();
  const snap = await store.load();
  const rt = createRuntime(snap, Object.assign(envOpts(), { sheetUrl: store.url }, opts));
  const result = callApi(rt, fn, args);
  await store.apply(rt.effects.ops);
  await deliver(rt.effects);
  return result;
}

/** Email via Resend (if RESEND_API_KEY) and webhook POSTs queued by the shared code. */
async function deliver(effects) {
  for (const m of effects.mail) {
    if (!process.env.RESEND_API_KEY) { console.log('[mail skipped: RESEND_API_KEY not set]', m.to, m.subject); continue; }
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: process.env.MAIL_FROM || 'Cadence Tracker <onboarding@resend.dev>',
        to: String(m.to).split(/[,;\s]+/).filter(Boolean),
        cc: m.cc ? String(m.cc).split(/[,;\s]+/).filter(Boolean) : undefined,
        subject: m.subject, html: m.htmlBody, text: m.body
      })
    });
    if (!r.ok) console.error('Resend error', r.status, await r.text());
  }
  for (const f of effects.fetches) {
    try {
      await fetch(f.url, { method: (f.options.method || 'post').toUpperCase(), headers: { 'content-type': f.options.contentType || 'application/json' }, body: f.options.payload });
    } catch (e) { console.error('Webhook failed', f.url, e.message); }
  }
}

const PUBLIC_FNS = ['apiHandlerGet', 'apiHandlerSubmit'];

/** Node/Vercel handler for /api/rpc. */
async function rpc(req, res) {
  const secure = origin(req).startsWith('https://');
  const send = (status, obj, headers) => {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    for (const [k, v] of Object.entries(headers || {})) res.setHeader(k, v);
    res.end(JSON.stringify(obj));
  };
  try {
    if (req.method === 'GET') {
      const fn = new URL(req.url, 'http://x').searchParams.get('fn');
      if (fn === 'publicConfig') return send(200, { googleClientId: process.env.GOOGLE_CLIENT_ID || '' });
      return send(405, { error: 'Use POST' });
    }
    if (req.method !== 'POST') return send(405, { error: 'Use POST' });
    // JSON only: a cross-site form cannot send this content type without a CORS preflight.
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return send(415, { error: 'JSON required' });
    const body = await readJson(req);
    const fn = String(body.fn || '');
    const args = Array.isArray(body.args) ? body.args : [];

    if (fn === 'login') {
      const email = await verifyLogin(args[0]);
      return send(200, { result: { email } }, { 'set-cookie': auth.sessionCookie(email, secure) });
    }
    if (fn === 'logout') return send(200, { result: true }, { 'set-cookie': auth.clearCookie(secure) });
    if (!/^api[A-Z]\w+$/.test(fn)) return send(400, { error: 'Unknown function' });

    let email = '';
    if (!PUBLIC_FNS.includes(fn)) {
      email = process.env.STORE === 'memory' && process.env.DEV_USER ? process.env.DEV_USER : auth.sessionEmail(req);
      if (!email) return send(401, { error: 'Please sign in.' });
    }
    const result = await run(fn, args, { email, handlerBase: origin(req) + '/h' });
    return send(200, { result });
  } catch (e) {
    const msg = String(e && e.message || e).replace(/^Error:\s*/, '');
    const status = e.status || (/sign in/i.test(msg) ? 401 : (/not configured|SESSION_SECRET|GOOGLE_/.test(msg) ? 500 : 400));
    if (status === 500) console.error(e);
    return send(status, { error: msg });
  }
}

async function verifyLogin(credential) {
  if (!credential) throw new Error('Missing Google credential.');
  // Domain from env, else from the config tab.
  let domain = process.env.ALLOWED_DOMAIN || '';
  if (!domain) {
    const snap = await getStore().load();
    const row = (snap.config || []).find((r) => r.key === 'allowed_domain');
    domain = row ? row.value : '';
  }
  return auth.verifyGoogle(credential, domain);
}

function readJson(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  if (typeof req.body === 'string') return Promise.resolve(JSON.parse(req.body || '{}'));
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) reject(new Error('Too large')); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { reject(new Error('Bad JSON')); } });
    req.on('error', reject);
  });
}

/** Handler for /api/cron (Vercel Cron, daily). */
async function cron(req, res) {
  const want = process.env.CRON_SECRET;
  if (!want || req.headers.authorization !== 'Bearer ' + want) {
    res.statusCode = 401; return res.end('unauthorized');
  }
  try {
    const sent = await run('sendDailySummary', [], { email: '' });
    res.statusCode = 200; res.end(JSON.stringify({ sent }));
  } catch (e) {
    console.error(e); res.statusCode = 500; res.end(String(e.message));
  }
}

module.exports = { rpc, cron, run, getStore, setStore, extractId };

/** Request handling shared by api/rpc.js, api/cron.js and the local dev server. */
const { createRuntime, callApi } = require('./runtime');
const xlsx = require('./xlsx');
const { PgStore } = require('./store');
const { connectionString, pgDb, pgliteDb, isPreview } = require('./db');
const auth = require('./auth');

let STORE = null;

/** Postgres from DATABASE_URL in production; PGlite when LOCAL_DB is set (local dev/tests). */
function getStore() {
  if (STORE) return STORE;
  const url = connectionString();
  if (url) STORE = new PgStore(pgDb(url));
  else if (process.env.LOCAL_DB !== undefined) STORE = new PgStore(pgliteDb(process.env.LOCAL_DB));
  else if (isPreview()) throw Object.assign(new Error('Test copy not configured: connect the test database (TEST_DATABASE_URL) to Preview. The live database is never used here.'), { status: 500 });
  else throw Object.assign(new Error('Server not configured: connect a Postgres database (DATABASE_URL). See README → Deploy.'), { status: 500 });
  return STORE;
}

/* Test copies: an empty test database is filled with demo campaigns and a demo login
   (owner@wldd.in / demo-password), so there is something to try. Never runs on the live site. */
let demoReady = null;
function previewDemo() {
  if (!isPreview()) return Promise.resolve();
  if (!demoReady) {
    demoReady = (async () => {
      const store = getStore();
      await store.ensureSetup();
      if ((await store.countUsers()) > 0) return;
      const { seed } = require('../dev/seed');
      await store.createUser('owner@wldd.in', 'Demo Owner', auth.hashPassword('demo-password'));
      await store.setConfig({ team_code: 'DEMO2026' });
      const rt = createRuntime(await store.load(), { email: 'owner@wldd.in', admins: 'owner@wldd.in' });
      seed(rt.ctx);
      await store.apply(rt.effects.ops);
    })().catch((e) => { demoReady = null; throw e; });
  }
  return demoReady;
}
function setStore(s) { STORE = s; }

/* The company is WLDD: handler links always use the wldd address. The old wltd address still serves
   the same live site (old links and logins keep working); only newly copied links change. */
const MAIN_ADDRESS = 'https://wldd-satellites-tracker.vercel.app';
const OLD_ADDRESSES = ['https://wltd-cadence-tracker.vercel.app', 'https://wltd-cadence-tracker-wldd3.vercel.app'];
function linkBase(req) {
  const o = origin(req);
  return OLD_ADDRESSES.indexOf(o) >= 0 ? MAIN_ADDRESS : o;
}

function origin(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  const proto = (req.headers['x-forwarded-proto'] || (local ? 'http' : 'https')).split(',')[0];
  return proto + '://' + host;
}

const envAdmins = () => String(process.env.ADMINS || '').toLowerCase().split(/[\s,;]+/).filter(Boolean);
const err = (msg, status) => Object.assign(new Error(msg), { status });

/** Run one shared API function against a snapshot, then persist its writes. */
async function run(fn, args, opts, snap) {
  const store = getStore();
  snap = snap || await store.load();
  const rt = createRuntime(snap, opts);
  const result = callApi(rt, fn, args);
  await store.apply(rt.effects.ops);
  await deliver(rt.effects);
  return result;
}

/** Send one email via Resend. True if it was accepted. */
async function sendMail(m) {
  if (!process.env.RESEND_API_KEY) { console.log('[mail skipped: RESEND_API_KEY not set]', m.to, m.subject); return false; }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: process.env.MAIL_FROM || 'WLDD Satellites Tracker <onboarding@resend.dev>',
      to: String(m.to).split(/[,;\s]+/).filter(Boolean),
      cc: m.cc ? String(m.cc).split(/[,;\s]+/).filter(Boolean) : undefined,
      subject: m.subject, html: m.htmlBody, text: m.body
    })
  });
  if (!r.ok) console.error('Resend error', r.status, await r.text());
  return r.ok;
}

/** Email via Resend (if RESEND_API_KEY) and webhook POSTs queued by the shared code. */
async function deliver(effects) {
  for (const m of effects.mail) await sendMail(m);
  for (const f of effects.fetches) {
    try {
      if (!/^https:\/\//i.test(f.url)) continue;
      await fetch(f.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: f.options.payload });
    } catch (e) { console.error('Webhook failed', f.url, e.message); }
  }
}

// ----------------------------------------------------------- accounts ---

/** The signed-in manager, or null. Sessions die when the password changes or the user is removed. */
async function currentUser(req) {
  const s = auth.session(req);
  if (!s) return null;
  const u = await getStore().user(String(s.email).toLowerCase());
  if (!u || auth.passwordVersion(u.password_hash) !== s.v) return null;
  return { email: u.email, name: u.name, isAdmin: !!u.is_admin || envAdmins().includes(u.email), hash: u.password_hash };
}

async function allowedDomain() {
  const d = process.env.ALLOWED_DOMAIN || await getStore().getConfig('allowed_domain');
  return String(d || '').trim().toLowerCase().replace(/^@/, '');
}

function cleanEmail(e) {
  const email = String(e || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw err('Enter a valid email address.', 400);
  return email;
}
function checkNewPassword(pw) {
  if (String(pw || '').length < 8) throw err('Password must be at least 8 characters.', 400);
}

async function signup(d) {
  const store = getStore();
  const email = cleanEmail(d.email);
  const name = String(d.name || '').trim().slice(0, 80);
  if (!name) throw err('Enter your name.', 400);
  checkNewPassword(d.password);
  const first = (await store.countUsers()) === 0;
  if (!first) {
    const code = await store.getConfig('team_code');
    if (!code || String(d.code || '').trim().toUpperCase() !== code) throw err('Wrong team code. Ask your admin for the current code.', 403);
    const domain = await allowedDomain();
    if (domain && email.split('@')[1] !== domain) throw err('Use your @' + domain + ' email address.', 403);
  }
  const hash = auth.hashPassword(d.password);
  await store.createUser(email, name, hash);
  if (first && !(await store.getConfig('team_code'))) await store.setConfig({ team_code: auth.randomCode(8) });
  return { email, v: auth.passwordVersion(hash) };
}

async function login(d) {
  const email = String(d.email || '').trim().toLowerCase();
  const u = email && await getStore().user(email);
  // Same message (and scrypt cost) whether or not the account exists.
  const ok = auth.checkPassword(String(d.password || ''), u ? u.password_hash : 'scrypt$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  if (!u || !ok) throw err('Wrong email or password.', 401);
  return { email, v: auth.passwordVersion(u.password_hash) };
}

// ---- forgot password: a 6-digit code by email

/* Needs MAIL_FROM too: Resend's shared sender only delivers to the Resend account's own address. */
const resetByEmail = () => !!(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
/* Test copies without email show the demo account's code on screen, so the flow can be tried. Never on the live site. */
const DEMO_EMAIL = 'owner@wldd.in';
const resetDemo = () => isPreview() && !resetByEmail();

/** Always gives the same answer, after about the same time, so it can't be used to find out who has an account. */
async function requestPasswordCode(d) {
  const email = cleanEmail(d.email);
  if (!resetByEmail() && !resetDemo()) throw err('Ask your admin to reset your password.', 400);
  const pause = new Promise((r) => setTimeout(r, process.env.LOCAL_DB !== undefined ? 0 : 1500));
  const out = { sent: true };
  const store = getStore();
  if (await store.user(email)) {
    const code = auth.emailCode();
    if (resetDemo()) {
      if (email === DEMO_EMAIL && await store.startPasswordCode(email, auth.emailCodeHash(email, code))) out.demoCode = code;
    } else if (await store.startPasswordCode(email, auth.emailCodeHash(email, code))) {
      const line = 'It works for 10 minutes. If you did not ask for this, ignore this email: your password has not changed.';
      try {
        await sendMail({
          to: email, subject: 'Your WLDD Satellites Tracker code',
          body: 'Your code to set a new password is ' + code + '.\n\n' + line + '\nNever share this code with anyone.',
          htmlBody: '<div style="font-family:Arial,sans-serif;font-size:15px;color:#141414"><p>Your code to set a new password:</p>' +
            '<p style="font-size:30px;font-weight:bold;letter-spacing:6px;margin:16px 0">' + code + '</p><p>' + line + '</p><p>Never share this code with anyone.</p></div>'
        });
      } catch (e) { console.error('Password code email failed', e.message); }
    }
  }
  await pause;
  return out;
}

async function resetWithCode(d) {
  const email = cleanEmail(d.email);
  checkNewPassword(d.password); // before the code, so a short password doesn't use up a try
  const code = String(d.code || '').replace(/\s/g, '');
  const store = getStore();
  if (!/^\d{6}$/.test(code) || !(await store.usePasswordCode(email, auth.emailCodeHash(email, code)))) {
    throw err('That code is wrong or has expired. Check it, or ask for a new one.', 400);
  }
  const hash = auth.hashPassword(d.password);
  await store.updateUser(email, { password_hash: hash });
  return { email, v: auth.passwordVersion(hash) };
}

const CONFIG_KEYS = ['allowed_domain', 'platforms', 'verify_username', 'count_only_approved', 'summary_cc', 'whatsapp_webhook_url'];

/** Account / team functions (not part of the shared campaign logic). */
const ACCOUNT = {
  async apiAccountAdminData(u) {
    const store = getStore();
    const snap = await store.load();
    const cfg = Object.fromEntries(snap.config.map((r) => [r.key, r.value]));
    let teamCode = cfg.team_code;
    if (!teamCode) { teamCode = auth.randomCode(8); await store.setConfig({ team_code: teamCode }); }
    const users = (await store.users()).map((x) => ({ ...x, is_admin: x.is_admin || envAdmins().includes(x.email) }));
    return {
      teamCode, domain: process.env.ALLOWED_DOMAIN || cfg.allowed_domain || '', users, emailEnabled: !!process.env.RESEND_API_KEY,
      config: Object.fromEntries(CONFIG_KEYS.map((k) => [k, cfg[k] || '']))
    };
  },
  async apiAccountRegenerateCode() { await getStore().setConfig({ team_code: auth.randomCode(8) }); return true; },
  async apiAccountSaveSettings(u, values) {
    const out = {};
    for (const k of CONFIG_KEYS) {
      if (values && values[k] !== undefined) out[k] = String(values[k]).trim().slice(0, 2000);
    }
    if (out.allowed_domain) out.allowed_domain = out.allowed_domain.toLowerCase().replace(/^@/, '');
    if (out.whatsapp_webhook_url && !/^https:\/\//i.test(out.whatsapp_webhook_url)) throw err('The webhook URL must start with https://', 400);
    await getStore().setConfig(out);
    return { platforms: String(out.platforms || '').split(',').map((s) => s.trim()).filter(Boolean) };
  },
  async apiAccountSetAdmin(u, email, on) {
    email = String(email || '').toLowerCase();
    if (email === u.email) throw err('You cannot change your own admin status.', 400);
    if (!(await getStore().user(email))) throw err('No such user.', 404);
    await getStore().updateUser(email, { is_admin: !!on });
    return true;
  },
  async apiAccountResetPassword(u, email) {
    email = String(email || '').toLowerCase();
    if (!(await getStore().user(email))) throw err('No such user.', 404);
    const temp = auth.randomCode(4) + '-' + auth.randomCode(4) + '-' + auth.randomCode(4);
    await getStore().updateUser(email, { password_hash: auth.hashPassword(temp) });
    return temp;
  },
  async apiAccountRemoveUser(u, email) {
    email = String(email || '').toLowerCase();
    if (email === u.email) throw err('You cannot remove yourself.', 400);
    await getStore().deleteUser(email);
    return true;
  }
};
const ADMIN_ONLY = Object.keys(ACCOUNT);

const PUBLIC_FNS = ['apiHandlerGet', 'apiHandlerSubmit', 'apiHandlerSubmitMany'];

/** Node/Vercel handler for /api/rpc. */
async function submitOneByOne(token, text, opts) {
  const store = getStore();
  const links = [...new Set(String(text || '').split(/[\s,]+/).map((t) => t.trim()).filter(Boolean))].slice(0, 30);
  const results = [];
  for (const url of links) {
    try {
      const s = await run('apiHandlerSubmit', [token, url], opts, await store.loadForToken(token));
      results.push({ url, ok: !!(s.submit && s.submit.ok), share: !!(s.submit && s.submit.share), already: !!(s.submit && s.submit.already), error: s.submit && !s.submit.ok ? s.submit.error : (s.ok === false ? s.error : '') });
    } catch (e) {
      if (e.status !== 409) throw e;
      results.push({ url, ok: false, error: 'This post was already submitted for another page.' });
    }
  }
  const state = await run('apiHandlerGet', [token], opts, await store.loadForToken(token));
  const saved = results.filter((x) => x.ok).length;
  const already = results.filter((x) => x.already).length;
  state.batch = { results, saved, already, failed: results.length - saved - already, shared: results.filter((x) => x.ok && x.share).length };
  return state;
}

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
    await previewDemo();
    if (req.method === 'GET') {
      const fn = new URL(req.url, 'http://x').searchParams.get('fn');
      if (fn === 'publicConfig') {
        const n = await getStore().countUsers();
        return send(200, { firstUser: n === 0, domain: await allowedDomain(), reset: resetByEmail() || resetDemo() });
      }
      return send(405, { error: 'Use POST' });
    }
    if (req.method !== 'POST') return send(405, { error: 'Use POST' });
    // JSON only: a cross-site form cannot send this content type without a CORS preflight.
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return send(415, { error: 'JSON required' });
    const body = await readJson(req);
    const fn = String(body.fn || '');
    const args = Array.isArray(body.args) ? body.args : [];

    if (fn === 'requestPasswordCode') return send(200, { result: await requestPasswordCode(args[0] || {}) });
    const SIGN_IN = { signup, login, resetWithCode };
    if (Object.hasOwn(SIGN_IN, fn)) {
      const s = await SIGN_IN[fn](args[0] || {});
      return send(200, { result: { email: s.email } }, { 'set-cookie': auth.sessionCookie(s.email, s.v, secure) });
    }
    if (fn === 'logout') return send(200, { result: true }, { 'set-cookie': auth.clearCookie(secure) });
    if (!/^api[A-Z]\w+$/.test(fn)) return send(400, { error: 'Unknown function' });

    // ---- handler (public, token-scoped)
    if (PUBLIC_FNS.includes(fn)) {
      const store = getStore();
      const snap = await store.loadForToken(args[0]);
      const opts = { email: '', handlerBase: linkBase(req) + '/h' };
      try {
        return send(200, { result: await run(fn, args, opts, snap) });
      } catch (e) {
        if (e.status === 409 && fn === 'apiHandlerSubmitMany') {
          // A link in the batch was already counted for another page (only the database
          // can see that). Save the batch one link at a time so the rest still go in.
          return send(200, { result: await submitOneByOne(args[0], args[1], opts) });
        }
        if (e.status !== 409 || fn !== 'apiHandlerSubmit') throw e;
        // Same post already counted for another page (caught by the database).
        const state = await run('apiHandlerGet', [args[0]], opts, await store.loadForToken(args[0]));
        state.submit = { ok: false, error: 'This post was already submitted for another page.' };
        return send(200, { result: state });
      }
    }

    // ---- managers
    const user = await currentUser(req);
    if (!user) return send(401, { error: 'Please sign in.' });

    if (fn === 'apiAccountChangePassword') {
      if (!auth.checkPassword(String(args[0] || ''), user.hash)) throw err('Current password is wrong.', 400);
      checkNewPassword(args[1]);
      const hash = auth.hashPassword(args[1]);
      await getStore().updateUser(user.email, { password_hash: hash });
      return send(200, { result: true }, { 'set-cookie': auth.sessionCookie(user.email, auth.passwordVersion(hash), secure) });
    }
    if (ADMIN_ONLY.includes(fn)) {
      if (!user.isAdmin) throw err('Admins only.', 403);
      return send(200, { result: await ACCOUNT[fn](user, ...args) });
    }

    const opts = {
      email: user.email, name: user.name, handlerBase: linkBase(req) + '/h',
      admins: user.isAdmin ? user.email : 'nobody@invalid', allowedDomain: ''
    };
    if (fn === 'apiExportXlsx') {
      // Formatted Excel workbook: data (and the permission check) come from the shared code.
      // args: [campaignId, 'plain'?] — 'plain' = unstyled rows, one tab per page.
      const plain = args[1] === 'plain';
      const data = await run('apiExportWorkbookData', [args[0]], opts);
      const buf = plain ? await xlsx.buildPlainWorkbook(data) : await xlsx.buildWorkbook(data);
      return send(200, { result: { filename: xlsx.filename(data, plain), base64: Buffer.from(buf).toString('base64') } });
    }
    const result = await run(fn, args, opts);
    return send(200, { result });
  } catch (e) {
    const msg = String(e && e.message || e).replace(/^Error:\s*/, '');
    const status = e.status || (/sign in/i.test(msg) ? 401 : (/not configured|ECONN|ENOTFOUND|password authentication/i.test(msg) ? 500 : 400));
    if (status >= 500) console.error(e);
    return send(status, { error: msg });
  }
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

/** Handler for /api/cron (Vercel Cron, daily). Needs CRON_SECRET to be set. */
async function cron(req, res) {
  const want = process.env.CRON_SECRET;
  if (!want || req.headers.authorization !== 'Bearer ' + want) {
    res.statusCode = 401; return res.end('unauthorized (set CRON_SECRET to enable the daily summary)');
  }
  try {
    const sent = await run('sendDailySummary', [], { email: '' });
    res.statusCode = 200; res.end(JSON.stringify({ sent }));
  } catch (e) {
    console.error(e); res.statusCode = 500; res.end(String(e.message));
  }
}

module.exports = { rpc, cron, run, getStore, setStore, origin, linkBase };

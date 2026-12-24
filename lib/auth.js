/** Manager accounts: password hashing and a signed session cookie. */
const crypto = require('crypto');
const { connectionString } = require('./db');

const COOKIE = 'cadence_session';
const MAX_AGE = 30 * 24 * 3600; // 30 days

/**
 * HMAC key for sessions: SESSION_SECRET if set, otherwise derived from the
 * (secret) database URL so a fresh deploy works with no extra setting.
 */
function secret() {
  const s = process.env.SESSION_SECRET;
  if (s && s.length >= 16) return s;
  const db = connectionString();
  if (db) return crypto.createHash('sha256').update('cadence-session|' + db).digest('hex');
  if (process.env.NODE_ENV !== 'production' && process.env.LOCAL_DB !== undefined) return 'local-dev-only-secret';
  throw new Error('Server not configured: connect a database (DATABASE_URL). See README.');
}

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  return body + '.' + mac;
}

function verify(token) {
  if (!token || token.indexOf('.') < 0) return null;
  const [body, mac] = token.split('.');
  const want = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  const a = Buffer.from(mac || ''), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!p.email || !p.exp || p.exp < Date.now() / 1000) return null;
    return p;
  } catch (e) { return null; }
}

function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

/** {email, v} from the cookie, or null. v = password version, so a reset signs out old sessions. */
function session(req) {
  return verify(readCookie(req, COOKIE));
}

function sessionCookie(email, v, secure) {
  const token = sign({ email, v, exp: Math.floor(Date.now() / 1000) + MAX_AGE });
  return COOKIE + '=' + encodeURIComponent(token) + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + MAX_AGE + (secure ? '; Secure' : '');
}

function clearCookie(secure) {
  return COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' + (secure ? '; Secure' : '');
}

// ---- passwords (scrypt)
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(pw), salt, 32, { N: 16384, r: 8, p: 1 });
  return 'scrypt$' + salt.toString('base64url') + '$' + key.toString('base64url');
}

function checkPassword(pw, stored) {
  const [alg, salt, key] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !salt || !key) return false;
  const got = crypto.scryptSync(String(pw), Buffer.from(salt, 'base64url'), 32, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(key, 'base64url');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

/** Short fingerprint of the stored hash, kept in the cookie. */
function passwordVersion(stored) {
  return crypto.createHash('sha256').update(String(stored)).digest('base64url').slice(0, 10);
}

/** 6-digit emailed code, and the keyed hash that is stored instead of it. */
function emailCode() { return String(crypto.randomInt(0, 1000000)).padStart(6, '0'); }
function emailCodeHash(email, code) {
  return crypto.createHmac('sha256', secret()).update('password-code|' + email + '|' + code).digest('base64url');
}

function randomCode(len) {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const b = crypto.randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i++) s += abc[b[i] % abc.length];
  return s;
}

module.exports = { sign, verify, session, sessionCookie, clearCookie, hashPassword, checkPassword, passwordVersion, emailCode, emailCodeHash, randomCode, COOKIE };

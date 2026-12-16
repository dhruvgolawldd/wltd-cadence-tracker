/** Google sign-in for managers + a signed session cookie. */
const crypto = require('crypto');

const COOKIE = 'cadence_session';
const MAX_AGE = 30 * 24 * 3600; // 30 days

function secret() {
  const s = process.env.SESSION_SECRET;
  if (!s || s.length < 16) throw new Error('SESSION_SECRET is missing or too short (use 32+ random characters). See README.');
  return s;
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
  const a = Buffer.from(mac), b = Buffer.from(want);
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

function sessionEmail(req) {
  const p = verify(readCookie(req, COOKIE));
  return p ? String(p.email).toLowerCase() : '';
}

function sessionCookie(email, secure) {
  const token = sign({ email, exp: Math.floor(Date.now() / 1000) + MAX_AGE });
  return COOKIE + '=' + encodeURIComponent(token) + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + MAX_AGE + (secure ? '; Secure' : '');
}

function clearCookie(secure) {
  return COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' + (secure ? '; Secure' : '');
}

/** Verify a Google Identity Services credential (ID token). Returns the verified email. */
async function verifyGoogle(credential, allowedDomain) {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) throw new Error('GOOGLE_CLIENT_ID is not set. See README.');
  const { OAuth2Client } = require('google-auth-library');
  const ticket = await new OAuth2Client(clientId).verifyIdToken({ idToken: credential, audience: clientId });
  const p = ticket.getPayload();
  if (!p || !p.email || !p.email_verified) throw new Error('Google did not confirm this email address.');
  const email = p.email.toLowerCase();
  const domain = String(allowedDomain || '').trim().toLowerCase().replace(/^@/, '');
  if (domain && email.split('@')[1] !== domain) throw new Error('Please sign in with your @' + domain + ' account.');
  return email;
}

module.exports = { sign, verify, sessionEmail, sessionCookie, clearCookie, verifyGoogle, COOKIE };

/**
 * Postgres storage (Neon on Vercel, PGlite locally and in tests).
 *
 * The shared app logic works on a snapshot of the tables and records its
 * writes as ops; this store loads snapshots and applies the ops in one
 * transaction. Handler requests load only the one page they need.
 */
const { SCHEMA } = require('./runtime');

const APP_TABLES = ['campaigns', 'pages', 'posts', 'config'];
const KEY = { campaigns: 'id', pages: 'id', posts: 'id', config: 'key' };

const DDL = [
  `CREATE TABLE IF NOT EXISTS campaigns (
     id text PRIMARY KEY, name text NOT NULL DEFAULT '', platform text NOT NULL DEFAULT '',
     target_per_day text NOT NULL DEFAULT '', start text NOT NULL DEFAULT '', "end" text NOT NULL DEFAULT '',
     owner text NOT NULL DEFAULT '', created_at text NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS pages (
     id text PRIMARY KEY, campaign_id text NOT NULL DEFAULT '', username text NOT NULL DEFAULT '',
     profile_url text NOT NULL DEFAULT '', target_override text NOT NULL DEFAULT '', token text NOT NULL DEFAULT '',
     status text NOT NULL DEFAULT 'active', created_at text NOT NULL DEFAULT '', start text NOT NULL DEFAULT '')`,
  `CREATE INDEX IF NOT EXISTS pages_campaign ON pages (campaign_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS pages_token ON pages (token)`,
  `CREATE TABLE IF NOT EXISTS posts (
     id text PRIMARY KEY, page_id text NOT NULL DEFAULT '', post_url text NOT NULL DEFAULT '',
     submitted_at text NOT NULL DEFAULT '', date text NOT NULL DEFAULT '')`,
  `ALTER TABLE pages ADD COLUMN IF NOT EXISTS handler_name text NOT NULL DEFAULT ''`,
  `ALTER TABLE pages ADD COLUMN IF NOT EXISTS handler_phone text NOT NULL DEFAULT ''`,
  `ALTER TABLE pages ADD COLUMN IF NOT EXISTS monthly_cost text NOT NULL DEFAULT ''`,
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS managers text NOT NULL DEFAULT ''`,
  `ALTER TABLE posts ADD COLUMN IF NOT EXISTS review text NOT NULL DEFAULT ''`,
  `ALTER TABLE posts ADD COLUMN IF NOT EXISTS review_note text NOT NULL DEFAULT ''`,
  `CREATE INDEX IF NOT EXISTS posts_page ON posts (page_id)`,
  // One post can only ever be counted once: unique on the post's shortcode,
  // so /p/X/ and /reel/X/ count as the same post.
  `CREATE UNIQUE INDEX IF NOT EXISTS posts_code ON posts ((substring(post_url from '/(?:p|reel|tv)/([A-Za-z0-9_-]+)')))`,
  // Share links (instagram.com/share/CODE/) can't be matched to a post until a manager confirms them,
  // but the same share link still can't be counted twice.
  `CREATE UNIQUE INDEX IF NOT EXISTS posts_share ON posts ((substring(post_url from '/share/([A-Za-z0-9_-]+)')))`,
  `CREATE TABLE IF NOT EXISTS config (key text PRIMARY KEY, value text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS users (
     email text PRIMARY KEY, name text NOT NULL DEFAULT '', password_hash text NOT NULL,
     is_admin boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now())`,
  // "Forgot password" codes: one row per account. code_hash is '' once used or cancelled; the row stays for the send limit.
  `CREATE TABLE IF NOT EXISTS password_codes (
     email text PRIMARY KEY, code_hash text NOT NULL, expires_at timestamptz NOT NULL, attempts int NOT NULL DEFAULT 0,
     sent_at timestamptz NOT NULL DEFAULT now(), window_start timestamptz NOT NULL DEFAULT now(), sent_count int NOT NULL DEFAULT 1)`
];

const q = (name) => '"' + name + '"';
const cols = (table) => SCHEMA.schema[table];

class PgStore {
  /**
   * db: { query(text, params) → {rows}, transaction(fn(tx)) } — see lib/db.js.
   */
  constructor(db) { this.db = db; this.ready = null; }

  ensureSetup() {
    if (!this.ready) {
      this.ready = (async () => {
        for (const sql of DDL) await this.db.query(sql);
        for (const [key, value, notes] of SCHEMA.configDefaults) {
          await this.db.query('INSERT INTO config (key, value, notes) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING', [key, value, notes]);
        }
        await this.renamePlatforms();
      })().catch((e) => { this.ready = null; throw e; });
    }
    return this.ready;
  }

  /** Hotstar and JioCinema merged into JioHotstar: rename in campaigns and in the platform list. Idempotent. */
  async renamePlatforms() {
    const OLD = ['hotstar', 'disney+ hotstar', 'jiocinema', 'jio cinema'];
    await this.db.query("UPDATE campaigns SET platform = 'JioHotstar' WHERE lower(platform) = ANY($1)", [OLD]);
    const r = await this.db.query("SELECT value FROM config WHERE key = 'platforms'");
    if (!r.rows.length) return;
    const list = String(r.rows[0].value).split(',').map((s) => s.trim()).filter(Boolean);
    const next = [];
    for (const p of list) {
      const name = OLD.includes(p.toLowerCase()) ? 'JioHotstar' : p;
      if (!next.some((x) => x.toLowerCase() === name.toLowerCase())) next.push(name);
    }
    if (next.join(',') !== list.join(',')) await this.db.query("UPDATE config SET value = $1 WHERE key = 'platforms'", [next.join(',')]);
  }

  async select(table, where, params) {
    const list = cols(table).map(q).join(', ');
    const r = await this.db.query('SELECT ' + list + ' FROM ' + table + (where ? ' WHERE ' + where : ''), params || []);
    return r.rows.map((row) => {
      const o = {};
      for (const c of cols(table)) o[c] = row[c] === null || row[c] === undefined ? '' : String(row[c]);
      return o;
    });
  }

  /** Whole snapshot (manager requests). */
  async load() {
    await this.ensureSetup();
    const [campaigns, pages, posts, config] = await Promise.all(APP_TABLES.map((t) => this.select(t)));
    return { campaigns, pages, posts, config };
  }

  /** Snapshot for one handler token: its page, campaign and posts only. */
  async loadForToken(token) {
    await this.ensureSetup();
    const pages = await this.select('pages', 'token = $1', [String(token || '')]);
    if (!pages.length) return { campaigns: [], pages: [], posts: [], config: await this.select('config') };
    const p = pages[0];
    const [campaigns, posts, config] = await Promise.all([
      this.select('campaigns', 'id = $1', [p.campaign_id]),
      this.select('posts', 'page_id = $1', [p.id]),
      this.select('config')
    ]);
    return { campaigns, pages, posts, config };
  }

  /** Apply recorded writes atomically. */
  async apply(ops) {
    if (!ops.length) return;
    try {
      await this.db.transaction(async (tx) => {
        for (const op of ops) {
          const c = cols(op.table);
          const key = KEY[op.table];
          if (op.op === 'insert') {
            for (const row of op.rows) {
              await tx.query('INSERT INTO ' + op.table + ' (' + c.map(q).join(', ') + ') VALUES (' + c.map((_, i) => '$' + (i + 1)).join(', ') + ')',
                c.map((k) => row[k] ?? ''));
            }
          } else if (op.op === 'update') {
            const set = c.filter((k) => k !== key);
            await tx.query('UPDATE ' + op.table + ' SET ' + set.map((k, i) => q(k) + ' = $' + (i + 1)).join(', ') + ' WHERE ' + q(key) + ' = $' + (set.length + 1),
              [...set.map((k) => op.row[k] ?? ''), op.id]);
          } else if (op.op === 'delete') {
            await tx.query('DELETE FROM ' + op.table + ' WHERE ' + q(key) + ' = ANY($1)', [op.ids]);
          }
        }
      });
    } catch (e) {
      if (e && e.code === '23505' && /posts_(code|share)/.test(e.constraint || e.message || '')) {
        throw Object.assign(new Error('This post was already submitted.'), { status: 409 });
      }
      throw e;
    }
  }

  async setConfig(values) {
    await this.ensureSetup();
    for (const [key, value] of Object.entries(values)) {
      await this.db.query('INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, String(value)]);
    }
  }

  async getConfig(key) {
    await this.ensureSetup();
    const r = await this.db.query('SELECT value FROM config WHERE key = $1', [key]);
    return r.rows.length ? r.rows[0].value : '';
  }

  // ---- users
  async users() {
    await this.ensureSetup();
    const r = await this.db.query('SELECT email, name, is_admin, created_at FROM users ORDER BY created_at');
    return r.rows.map((u) => ({ email: u.email, name: u.name, is_admin: !!u.is_admin, created_at: String(u.created_at) }));
  }
  async user(email) {
    await this.ensureSetup();
    const r = await this.db.query('SELECT email, name, password_hash, is_admin FROM users WHERE email = $1', [email]);
    return r.rows[0] || null;
  }
  async countUsers() {
    await this.ensureSetup();
    const r = await this.db.query('SELECT count(*)::int AS n FROM users');
    return Number(r.rows[0].n);
  }
  /** Insert a user; the very first one becomes admin (atomically). Returns {is_admin}. */
  async createUser(email, name, hash) {
    await this.ensureSetup();
    const r = await this.db.query(
      'INSERT INTO users (email, name, password_hash, is_admin) VALUES ($1, $2, $3, NOT EXISTS (SELECT 1 FROM users)) ON CONFLICT (email) DO NOTHING RETURNING is_admin',
      [email, name, hash]);
    if (!r.rows.length) throw Object.assign(new Error('An account with this email already exists. Sign in instead.'), { status: 409 });
    return { is_admin: !!r.rows[0].is_admin };
  }
  async updateUser(email, patch) {
    const sets = [], vals = [];
    for (const [k, v] of Object.entries(patch)) { if (!['name', 'password_hash', 'is_admin'].includes(k)) continue; vals.push(v); sets.push(k + ' = $' + vals.length); }
    if (!sets.length) return;
    vals.push(email);
    await this.db.query('UPDATE users SET ' + sets.join(', ') + ' WHERE email = $' + vals.length, vals);
    // A new password, however it was set, cancels any emailed code.
    if (patch.password_hash) await this.db.query("UPDATE password_codes SET code_hash = '' WHERE email = $1", [email]);
  }
  async deleteUser(email) {
    await this.db.query('DELETE FROM users WHERE email = $1', [email]);
    await this.db.query('DELETE FROM password_codes WHERE email = $1', [email]);
  }

  // ---- forgot-password codes
  /** Store a new code (replacing the last one). False if one was sent under a minute ago, or 5 in the past hour. */
  async startPasswordCode(email, codeHash) {
    await this.ensureSetup();
    const r = await this.db.query(
      `INSERT INTO password_codes AS c (email, code_hash, expires_at) VALUES ($1, $2, now() + interval '10 minutes')
       ON CONFLICT (email) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, attempts = 0, sent_at = now(),
         sent_count = CASE WHEN c.window_start <= now() - interval '1 hour' THEN 1 ELSE c.sent_count + 1 END,
         window_start = CASE WHEN c.window_start <= now() - interval '1 hour' THEN now() ELSE c.window_start END
       WHERE c.sent_at <= now() - interval '1 minute' AND (c.sent_count < 5 OR c.window_start <= now() - interval '1 hour')
       RETURNING email`, [email, codeHash]);
    return r.rows.length > 0;
  }
  /** Use up a code. True only once, for the right code, within 10 minutes and 5 tries (each try is counted first). */
  async usePasswordCode(email, codeHash) {
    await this.ensureSetup();
    const t = await this.db.query(
      "UPDATE password_codes SET attempts = attempts + 1 WHERE email = $1 AND code_hash <> '' AND expires_at > now() AND attempts < 5 RETURNING email", [email]);
    if (!t.rows.length) return false;
    const r = await this.db.query("UPDATE password_codes SET code_hash = '' WHERE email = $1 AND code_hash = $2 RETURNING email", [email, codeHash]);
    return r.rows.length > 0;
  }
}

module.exports = { PgStore, DDL };

/**
 * Database connection.
 *   Production: DATABASE_URL (or POSTGRES_URL), as added by Vercel's Neon integration.
 *   Preview (test copies): TEST_DATABASE_URL only — a separate Neon database, never the live one.
 *   Local / tests: an in-process PGlite database (no install needed).
 * Both return { query(text, params) → {rows}, transaction(async (tx) => …) }.
 */

/** True on Vercel preview (test) deployments, built from a branch other than main. */
const isPreview = () => process.env.VERCEL_ENV === 'preview';

function connectionString() {
  // Test copies only ever use the separate test database (TEST_*, connected to Preview only).
  // There is deliberately no fallback to DATABASE_URL, so a test copy can never write to live data.
  if (isPreview()) return process.env.TEST_DATABASE_URL || process.env.TEST_POSTGRES_URL || '';
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_PRISMA_URL || process.env.NEON_DATABASE_URL || '';
}

let pool = null;
function pgDb(url) {
  const { Pool } = require('pg');
  if (!pool) {
    const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
    pool = new Pool({ connectionString: url, max: 3, idleTimeoutMillis: 10000, ssl: local ? false : { rejectUnauthorized: true } });
  }
  return {
    query: (text, params) => pool.query(text, params),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn({ query: (t, p) => client.query(t, p) });
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally { client.release(); }
    }
  };
}

/** In-process Postgres (WASM). dataDir '' = in memory. */
function pgliteDb(dataDir) {
  const { PGlite } = require('@electric-sql/pglite');
  const db = new PGlite(dataDir || undefined);
  return {
    query: (text, params) => db.query(text, params),
    transaction: (fn) => db.transaction((tx) => fn({ query: (t, p) => tx.query(t, p) })),
    close: () => db.close()
  };
}

module.exports = { connectionString, pgDb, pgliteDb, isPreview };

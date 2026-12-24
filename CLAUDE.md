# WLDD Satellites Tracker — working rules

Start by reading [`HANDOVER.md`](HANDOVER.md): where everything lives, what is built, decisions made and open ideas.

The dashboard is in daily use. Never push to `main` and never deploy to production without the owner's go-ahead.

1. Work on a branch (`claude/<topic>`), commit there, and open a pull request into `main`.
2. Deploy a test copy from the branch: `vercel deploy --yes --scope wldd3` (no `--prod`). Then point the fixed test address at it:
   `vercel alias set <preview-url> wldd-satellites-test.vercel.app --scope wldd3`, and give https://wldd-satellites-test.vercel.app with the PR.
3. Test copies (Vercel "Preview") use the separate test database (`TEST_DATABASE_URL`, Neon store
   `wldd-satellites-test-db`), never the live one — see `lib/db.js`. An empty test database fills itself
   with demo data; sign in with owner@wldd.in / demo-password.
4. Only after the PR is merged: `vercel deploy --prod --yes --scope wldd3`, then check the live site.

Before every commit: `node scripts/build.js && node dev/test.js && node dev/vercel-test.js`.

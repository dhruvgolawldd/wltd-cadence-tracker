# Handover: WLDD Satellites Tracker

Read this first when picking the project up in a new Claude session or account. It records where everything lives, what has
been built, the decisions behind it, and what is still open. The working rules are in [`CLAUDE.md`](CLAUDE.md); how the site
works for users is in [`README.md`](README.md).

> This repository is **public**. Never commit keys, tokens, passwords or anyone's personal details.

---

## 1. Where everything lives

| What | Where |
|---|---|
| Code | GitHub `dhruvgolawldd/wltd-cadence-tracker`, branch `main` |
| Hosting | Vercel, team **`wldd3`**, project **`wltd-cadence-tracker`** |
| Live site (main address) | https://wldd-satellites-tracker.vercel.app |
| Live site (old address, still works) | https://wltd-cadence-tracker.vercel.app |
| Test app (Vercel login needed) | https://wldd-satellites-test.vercel.app |
| Live database | Neon store `wltd-cadence-db`, connected to the Vercel project (`DATABASE_URL`) |
| Test database | Neon store `wldd-satellites-test-db`, connected to **Preview only** (`TEST_DATABASE_URL`) |
| Daily summary | Vercel cron `/api/cron`, 15:30 UTC (21:00 IST) |

The company name is **WLDD**. The old spelling "wltd" survives only in the GitHub repository name, the Vercel project
name and the old address. These are kept on purpose: renaming them could break links that handlers already have.

## 2. How it is built

- **`core/*.gs` and `core/*.html`:** the app, written in Apps Script style (the project started on Google Apps Script).
  - `Code.gs`: every API function (`api*`).
  - `Cadence.gs`: the cadence maths.
  - `Instagram.gs`: link parsing and cleaning.
  - `Db.gs`: the schema.
  - `App.html`: the managers' dashboard.
  - `Handler.html`: the handlers' page.
- **`lib/`:** the Vercel/Node layer.
  - `runtime.js` runs the core in a `vm` sandbox per request.
  - `store.js` (PgStore) applies all writes of a request in one Postgres transaction.
  - `db.js` picks the database.
  - `handler.js` serves `/api/rpc` and `/api/cron`, with login, cookies and the demo seeding of test copies.
  - `xlsx.js` builds the Excel exports.
- **`scripts/build.js`** builds `public/index.html` and `public/handler.html` from `core/`. The login screen lives in `build.js`.
- **API:** `POST /api/rpc` with `{fn, args}`. Only `api[A-Z]…` functions can be called. Handlers have no login; only
  `apiHandlerGet`, `apiHandlerSubmit` and `apiHandlerSubmitMany` are public, and they are keyed by the page's secret link token.
- **Tests:**
  - `node dev/test.js`: core tests, 37.
  - `node dev/vercel-test.js`: web layer on PGlite, 12.
  - `node dev/vercel-dev.js`: local preview at http://localhost:3000 with demo data (owner@wldd.in / demo-password).
    Handler links are printed in its log.

## 3. Working rules (summary; full version in `CLAUDE.md`)

The dashboard is in daily use. **Never push to `main` and never deploy to the live site without the owner's go-ahead.**

1. Work on a branch `claude/<topic>`, open a pull request, and deploy a test copy pointed at the test address.
2. The owner tries it on the test app. Explain changes in plain words: the owner is not a developer.
3. After the owner says to, merge (squash) and deploy to the live site, then check both addresses.

Practical notes for the cloud session:

- **Deploy and aliases.** Deploys use a Vercel token saved as a network secret for `api.vercel.com`. A new account
  needs its own token: Vercel → Account Settings → Tokens. Save it through the secure form, never in chat.
- **Allowed hosts.** The session's network must allow `wldd-satellites-tracker.vercel.app`, `wltd-cadence-tracker.vercel.app`
  and `wldd-satellites-test.vercel.app` to check the sites.
- **Test copies are behind Vercel login.** Check them with `vercel curl <path> --deployment https://wldd-satellites-test.vercel.app`.
- **Neon is not reachable directly** from the cloud sandbox. Work with data through the app or through Vercel.
- **Pull requests:** `gh pr create` does not work here (no GraphQL). Use
  `gh api repos/dhruvgolawldd/wltd-cadence-tracker/pulls -f title=… -f head=… -f base=main -F body=@file`.
  Merge with `gh api -X PUT …/pulls/<n>/merge -f merge_method=squash`. Deleting branches is not allowed from the session.
- **Clean up.** Remove `.env.local` after Vercel commands. A live deploy may ask the owner for approval in the session.
- **Commits:** sign as `WLDD`.

## 4. What is built (all live)

- **Managers and access**
  - Email/password accounts. The first sign-up is admin; others join with the team code.
  - Admins see all campaigns; owners and co-admins see their own.
  - Campaigns: name, platform (JioHotstar, Netflix, Prime Video, Zee5, SonyLIV, Aha, MX Player, Other), posts per page per
    day, start, end, owner, co-admins.
- **Pages**
  - Username, handler name and phone, optional target override, "count from" date, pause, remove, and a new link.
  - **Internal cost per month (₹).** Shows cost so far, whole-campaign cost and cost per counted post, using a 30-day month.
  - Costs show in the Excel summary and the CSV. **Handlers never see costs.**
- **Cadence** (Asia/Kolkata)
  - Expected = target × days from the page's start to min(today, end), both ends counted.
  - Behind = expected − counted posts.
  - Today's progress is shown separately from missed earlier days.
  - Behind pages are shown in red and sorted first; each campaign shows "cadence met / not met".
- **Handler page** (mobile)
  - Progress circle card (keep it: the owner likes it).
  - A paste box that takes up to 30 links at once.
  - A "Your posts" tab, closed by default, listing every post by day with filters (All / Approved / Checking / Rejected)
    and rejection reasons.
- **Submission checks**
  - Only instagram.com post and reel links are accepted, and escaped or Markdown-copied links are cleaned.
  - Duplicates are refused, with clear messages, also across pages and campaigns.
  - `/share/` links are accepted; a manager confirms them by pasting the real link.
- **Review**
  - Approve or reject, with a reason the handler sees. Decisions can be changed later.
  - Posts are approved automatically when added by a manager or when the link names the page.
  - Setting `count_only_approved` counts only approved posts.
- **Managers can add posts too:** several at once, with a date.
- **Exports**
  - "Export Excel": a formatted report with Summary, All posts and a tab per page.
  - Plain spreadsheet with a tab per page.
  - Plain CSVs.
- **Daily summary email** to owners (only works if `RESEND_API_KEY` is set; it is not set at the moment).
- **Design:** WLDD logo and colours (green #72ce85, pink #ed4c6f, yellow #f2c92d, purple #d37af4, ink #141414); light
  and dark mode.

## 5. Decisions made (don't undo without asking)

- **Old address stays as it is.** It is not redirected, because a redirect would force logins and risk old links.
  Instead, newly copied handler links always use the wldd address (`linkBase()` in `lib/handler.js`).
- **Test copies only ever use the test database.** There is no fallback to the live one, and a test copy refuses to
  start without it (`lib/db.js`, with a test in `dev/vercel-test.js`).
- **Handler page:** keep the live progress circle card exactly as it is, and keep the posts list behind the "Your posts" tab.
- **Animated shader background on the dashboard:** tried and **rejected** by the owner (pull request #5, closed). Don't re-add it.
- **On hold until the owner asks:**
  - Handler login by phone or email, with one login for several pages.
  - Auto-fetching posts and view tracking. These are now possible with ScrapeCreators; see below.

## 6. Open ideas (not started; the owner picks)

**In the tracker, needing no new service:**
1. Handler payouts: monthly statement per handler, paid/unpaid, optional deduction per missed post.
2. "Remind behind pages": ready-made WhatsApp messages, one tap each.
3. Read-only client report link, with no costs or handler details.
4. Page library (save a page once and reuse it) and "Duplicate campaign".
5. Paste a date with each link when adding old posts in bulk.
6. Faster review: "approve all from this page", keyboard shortcuts.
7. Activity log of who approved, rejected or changed what.
8. Posting calendar per page.

**With ScrapeCreators** (the owner has a key; it has **not** been saved anywhere yet):
- Check each pasted link automatically: that it belongs to the page, its real post date, and resolve share links.
  Most posts would then be approved without review.
- Views, likes and comments per post, plus cost per 1,000 views per page.
- Alerts when a page deletes a counted post.
- Automatic collection of each page's posts.
- The key goes in two places, never in chat or code:
  - for the Claude session, as a network secret for `api.scrapecreators.com`, header `x-api-key`;
  - for the app, as a Vercel environment variable (for example `SCRAPECREATORS_API_KEY`) set by the owner in Vercel.
- Check credit cost per lookup before building anything that runs on a schedule.

**Separate tools discussed:**
- page finder and vetting (fake followers, engagement),
- page database / rate card,
- proposal builder for clients,
- content kit for handlers,
- caption and meme ideas,
- trend radar,
- comment sentiment,
- case-study report generator,
- handler invoices.

## 7. Small leftovers

- **Merged branches still on GitHub:** `claude/test-database`, `claude/demo-wldd-email`, `claude/handler-minimal`,
  `claude/wldd-name`, and the rejected `claude/shader-background`. The owner can delete them on GitHub.
- **Old posts with the wrong date:** posts added on 17 Dec for 12–16 Dec carry the wrong date. To fix one, delete it and
  add it again with the right date, or build idea 5.

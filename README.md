# WLDD Satellites Tracker

A website for tracking how often each surrogate Instagram page posts during OTT campaigns.

- **Managers** sign in with an email and password. The first person to sign up becomes the **admin** and gets a team code. Colleagues sign up with that code.
- **Page handlers** don't need to log in. They open their personal link (`https://your-site.vercel.app/h?t=…`) on a phone, paste the Instagram post link and tap Submit.
- Data is stored in a **Postgres database** (Neon, connected through Vercel's free plan).
- The site is hosted on **Vercel**.

---

## Address

The live site is **https://wldd-satellites-tracker.vercel.app**, and handler links always use this address.
The old address `wltd-cadence-tracker.vercel.app` still serves the same site, so links shared earlier keep working.

## Deploy (about 5 minutes, no code)

1. **Import the project.** Go to [vercel.com/new](https://vercel.com/new), log in with GitHub, and click **Import** next to this repository. Click **Deploy**.
   - The first deploy works, but the site will say *"Server not configured"* until you add the database in the next step.
2. **Add the database.** In your Vercel project, open the **Storage** tab, click **Create Database**, choose **Neon (Serverless Postgres)**, and accept the defaults. Click **Connect** to link it to the project, keeping all environments ticked.
   - Vercel adds `DATABASE_URL` to the project automatically.
3. **Redeploy.** Open **Deployments**, click **⋯** on the latest deployment, then **Redeploy**.
4. **Create your account.** Open the site and create the first account. You become the admin. The app creates its tables on first use.
5. **Invite your team.** Click **⚙ → Team & settings** and copy the **team code**. Send it with the site link to your managers so they can sign up.

### Optional settings

| Variable (Vercel → Settings → Environment Variables) | What it does |
|---|---|
| `CRON_SECRET` | any random text. It turns on the daily summary at **9 PM IST**. |
| `RESEND_API_KEY`, `MAIL_FROM` | send emails: the daily summary, and the "Forgot password?" codes (free key at resend.com). Codes need **both**, and `MAIL_FROM` must be on a domain verified in Resend |
| `ALLOWED_DOMAIN` | only allow sign-ups from e.g. `wldd.in` emails. You can also set this in the app. |
| `ADMINS` | extra admin emails, separated by commas |

Redeploy after changing any variable. Vercel also redeploys automatically whenever you push to GitHub.

---

## Using it

**Managers**
1. Click **＋ New campaign** and enter the name, OTT platform, posts per page per day, start and end dates, and owner.
2. Click **＋ Add pages** and paste usernames or profile links, one per line. Add a number after a name to give that page its own daily target, e.g. `binge.daily 4`.
   - **Start counting from** defaults to today for a campaign that is already running, so a late page isn't instantly behind.
3. Click **⧉ Copy link** beside each page (or **⋯ → Copy all handler links**) and send the links to the handlers on WhatsApp.
4. Each page's **⋯** menu lets you view, add or delete posts, change the target or start date, pause or resume the page, **regenerate its link** (the old link stops working), or remove it.
5. **⇩ Export** downloads a per-page report CSV or a CSV of every post. Both open in Excel or Google Sheets.
6. Click your name at the top to change your password.

**Forgot password?** on the sign-in screen emails a 6-digit code (10 minutes, 5 tries) to set a new password. Until email is set up, it tells people to ask an admin.

**Admins** can open **⚙ Team & settings** to:
- see or regenerate the team code
- make other people admins
- reset a password (this gives you a temporary password to pass on)
- remove people from the team
- set the allowed email domain, the platform list, the username check, and the daily-summary CC address and WhatsApp webhook

Managers see their own campaigns. Admins see all of them.

**Handlers:** post on Instagram, use Share → Copy link, paste it into the page, and tap **Submit post**.

## How cadence is calculated
Dates use the Asia/Kolkata time zone.

- **Expected** = daily target × days from the page's start to **min(today, end date)**, counting both ends.
- **Behind** = max(0, expected − posts in that range). Today's posts count as due.
- **Today** progress is shown separately.

| Badge | Meaning |
|---|---|
| 🟢 On track | nothing owed |
| 🟡 N due today | only today's posts are still to come |
| 🔴 N behind | posts were missed on earlier days. These pages are shaded red and sorted to the top. |
| ⏸ Paused | not counted, and the handler can't submit |

**Cadence met** means every active page has behind = 0.

## Submission checks
- The link must be an instagram.com post or reel link. Tracking parameters like `?igsh=` are removed.
- **Duplicates are rejected**: each post (matched by its shortcode) can be counted only once, across all pages and campaigns. The database enforces this.
- The date and time (IST) are recorded automatically.
- If a link includes an account name that differs from the page's username, it is rejected. You can turn this off in settings. Most share links don't include a username, so this check only catches some mistakes.

## Daily summary
When `CRON_SECRET` is set, a Vercel Cron job runs daily at 21:00 IST. It emails each campaign owner the pages that are behind (if `RESEND_API_KEY` is set). If a WhatsApp/webhook URL is set in Team & settings, it also POSTs `{owner, date, behind_pages, text}` there, which you can connect to WhatsApp through Make or Zapier.

## Database

| Table | Columns |
|---|---|
| `campaigns` | id, name, platform, target_per_day, start, end, owner, created_at |
| `pages` | id, campaign_id, username, profile_url, target_override, token, status, created_at, start |
| `posts` | id, page_id, post_url, submitted_at, date |
| `config` | key, value, notes (settings) |
| `users` | email, name, password_hash (scrypt), is_admin, created_at |
| `password_codes` | "Forgot password?" codes (hashed), expiry, tries and send limits |

You can browse the data in the Neon console (Vercel → Storage → your database → **Open in Neon**). For spreadsheets, use **⇩ Export**.

---

## For developers

```bash
npm install
```
```bash
npm test
```
```bash
npm run dev
```
`npm run dev` serves a local preview at http://localhost:3000 with demo data. Sign in as `owner@wldd.in` / `demo-password`. It runs an in-process Postgres (PGlite), so you don't need to install a database. Use `EMPTY=1 npm run dev` to start empty.

- `core/` holds the app logic (cadence maths, Instagram parsing, campaign/page/post API, daily summary) and the HTML pages.
- `scripts/build.js` builds `lib/gas-core.js` and `public/`. Vercel runs it on every deploy.
- `lib/runtime.js` runs the core logic in a sandbox for each request.
- `lib/store.js` contains the Postgres schema, loads and saves data, and manages users. `lib/db.js` handles the connection.
- `lib/auth.js` covers passwords and sessions. `lib/handler.js` contains the request handling.
- `api/rpc.js` and `api/cron.js` are the Vercel functions.

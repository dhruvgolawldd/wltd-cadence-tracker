# WLTD Cadence Tracker

A website for tracking how often each surrogate Instagram page posts during OTT campaigns.

- **Managers** sign in with their WLTD Google account. They create campaigns, add pages, copy handler links and see who is behind.
- **Page handlers** don't need to log in. They open their personal link (`https://your-site.vercel.app/h?t=…`) on a phone, paste the Instagram post link and tap Submit.
- **Data** is stored in a **Google Sheet**, with one tab each for campaigns, pages and posts, plus a config tab. You can open the Sheet any time to see the raw data.
- The site is **hosted on Vercel**, and the free Hobby plan is enough.

---

## Deploy to Vercel (about 20 minutes, one time)

You will collect a few values in steps 1 to 3, then paste them into Vercel in step 4.

### 1. Create the Google Sheet
1. Go to **sheets.new** and name the Sheet **Cadence Tracker**.
2. Copy its URL from the address bar. This is `GOOGLE_SHEET_ID`.

The app adds its tabs automatically the first time it runs.

### 2. Create a Google "robot" account that can edit the Sheet
1. Open **console.cloud.google.com**. At the top, click **Select a project → New project**, name it `cadence-tracker` and click **Create**.
2. Go to **APIs & Services → Library**, search for **Google Sheets API**, and click **Enable**.
3. Go to **IAM & Admin → Service accounts → Create service account**. Name it `cadence-bot` and click **Done**. You can skip the optional steps.
4. Click the new service account and copy its email (`cadence-bot@…iam.gserviceaccount.com`). This is `GOOGLE_SERVICE_ACCOUNT_EMAIL`.
5. Open the **Keys** tab and choose **Add key → Create new key → JSON**. A file downloads.
   - Open the file in Notepad and copy the whole `private_key` value, from `-----BEGIN` to `END PRIVATE KEY-----\n`. This is `GOOGLE_PRIVATE_KEY`.
6. Go back to your Sheet and click **Share**. Paste the service account email, choose **Editor**, untick "Notify", and click **Share**.

### 3. Create the Google sign-in button for managers
1. In the same Cloud project, go to **APIs & Services → OAuth consent screen**.
   - Choose **Internal**, so only WLTD accounts can sign in.
   - Enter the app name `Cadence Tracker` and your email, then save.
2. Go to **APIs & Services → Credentials → Create credentials → OAuth client ID**.
   - Set **Application type** to **Web application**.
   - Under **Authorized JavaScript origins**, add your Vercel URL (for example `https://wltd-cadence.vercel.app`). You can add it after step 4 once you know the URL.
   - Click **Create** and copy the **Client ID**. This is `GOOGLE_CLIENT_ID`.

### 4. Deploy on Vercel
1. Put this folder in a GitHub repository (Claude can do this for you). Then go to **vercel.com → Add New → Project** and **Import** that repository.
2. Under **Environment Variables**, add the following:

| Name | Value |
|---|---|
| `GOOGLE_SHEET_ID` | the Sheet URL from step 1 |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL` | from step 2.4 |
| `GOOGLE_PRIVATE_KEY` | from step 2.5, including the BEGIN and END lines |
| `GOOGLE_CLIENT_ID` | from step 3.2 |
| `SESSION_SECRET` | any 32+ random characters (for example from generate-secret.vercel.app/32) |
| `ALLOWED_DOMAIN` | `wltd.in` (your email domain) |
| `ADMINS` | your email, plus anyone else who should see **all** campaigns, separated by commas |
| `CRON_SECRET` | another random string, used by the daily summary |
| `RESEND_API_KEY`, `MAIL_FROM` | *optional*, for the daily email. Get a key at resend.com. |

3. Click **Deploy**. When it finishes, copy the site URL.
   - If you haven't already, add that URL to **Authorized JavaScript origins** (step 3.2). Google can take a few minutes to accept it.
4. Open the site and sign in with Google. You're ready to go.

Vercel redeploys automatically whenever the GitHub repository changes.

---

## Using it

**Managers**
1. Click **＋ New campaign** and enter the name, platform, posts per page per day, start and end dates, and owner.
2. Click **＋ Add pages** and paste usernames or profile links, one per line. Add a number after a name to give that page its own daily target, e.g. `binge.daily 4`.
   - **Start counting from** defaults to today for a campaign that is already running, so a page added on day 10 isn't instantly 20 posts behind.
3. Click **⧉ Copy link** beside each page (or **⋯ → Copy all handler links**) and send the links to the handlers on WhatsApp.
4. Each page's **⋯** menu lets you view, add or delete posts, change the target or start date, pause or resume the page, **regenerate its link** (the old link stops working), or remove it.
5. **⇩ Export** downloads a per-page report CSV or a CSV of every post.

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
- Duplicates are rejected across all pages and campaigns.
- The date and time (IST) are recorded automatically.
- If a link includes an account name that differs from the page's username, it is rejected. You can turn this off with `verify_username` = `off` in the config tab. Most share links don't include a username, so this check only catches some mistakes.

## Daily summary
A Vercel Cron job (`vercel.json`) runs every day at **21:00 IST**. It emails each campaign owner the pages that are behind, using Resend if `RESEND_API_KEY` is set. If the config tab has a `whatsapp_webhook_url`, it also POSTs the summary there as JSON (`{owner, date, behind_pages, text}`), which you can connect to WhatsApp through Make or Zapier.

## The Google Sheet

| Tab | Columns |
|---|---|
| `campaigns` | id, name, platform, target_per_day, start, end, owner, created_at |
| `pages` | id, campaign_id, username, profile_url, target_override, token, status, created_at, start |
| `posts` | id, page_id, post_url, submitted_at, date |
| `config` | key, value, notes (platforms list, verify_username, summary CC, WhatsApp webhook…) |

Don't edit `id` or `token` cells, and don't share the Sheet with handlers, because it contains everyone's link tokens.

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
`npm run dev` serves a local preview with demo data at http://localhost:3000, with no Google setup needed.

- `apps-script/` holds the shared app logic and pages. It is written in Apps Script style so the same code also runs as a pure Google Apps Script app (`dist/Code.gs`, a single file to paste into Extensions → Apps Script).
- `scripts/build.js` builds `lib/gas-core.js` and the pages in `public/`. Vercel runs it on every deploy.
- `lib/runtime.js` runs the shared logic in a sandbox for each request. `lib/store.js` talks to the Google Sheets API. `lib/auth.js` handles Google sign-in and the session cookie. `api/rpc.js` and `api/cron.js` are the Vercel functions.

# Dump

A calm, zero-friction to-do app. Type, hit enter, done. Now synced between phone and laptop.

- Type anything → it's a to-do. Start with `idea:` → it goes to Ideas (maybes). Start with
  `long term:` (or `goal:`) → it goes to Long term (real goals, just not now: no reminders, can be
  broken into steps and marked done).
- Tap the circle to mark a to-do done; tap the task to edit it. Swipe left to delete. Every delete
  shows **Undo** for 10 seconds (so do marking done and moving to/from Ideas), and holding a row no longer deletes it.
- **Search:** the bar under the tabs finds to-dos and ideas (and anything finished in the last week).
- **Smart add:** Claude quietly pulls out a due date/time ("call dentist tomorrow 3pm") and a size
  (quick / medium / big). It shows as small gray text. Tap it to fix.
- **Prioritize:** tap it, pick your energy (low / med / high), get your top 3 with one line on why,
  plus a tiny first step for #1. Everything else folds into "Later".
- **Reminders** (web push): a morning nudge at the time you set, a ping at a task's due time, and a
  one-time "Still want this?" for anything untouched 5+ days (Do it / Break it down / Drop in the app).
  Quiet 10pm to 8am. Never more than 4 a day.
- **Break it down:** tap a task → **Break into steps** (or **Break it down** on a "Still want this?" card).
  Claude writes 3 to 5 small steps as a checklist under the task. Tick them off; when the last one is
  done, Dump offers to mark the whole task done.
- **Push back:** tap a task → Tomorrow / 3 days / Next week / Pick day. It waits in a folded
  "Pushed back" section and comes back on that day (also: **Tomorrow** in Wrap up, **Next week** on
  "Still want this?").
- **Reset:** when to-dos have sat untouched for 2 weeks, a small **Reset** link shows up on the To-do tab. It goes through
  at most 5, oldest first, one at a time: **Do it this week**, **Next month** or **Drop it**, each with Undo.
- **Wrap up** shows today's wins, then lets you keep or drop what's left.
- **This week** shows what you finished in the last 7 days.

## Use Dump from Claude (connector)

Ask Claude things like "what should I do today?", "plan my afternoon around my calendar", or
"add: renew license, call mom sunday". Claude reads and changes your Dump list directly.

1. In Claude: **Settings → Connectors → Add custom connector**.
2. Name: `Dump`. URL: `https://dump.bixjohnson.com/mcp`. Leave the advanced OAuth fields empty. Click **Add**.
3. Click **Connect**. A Dump page opens: type your Dump key (`AUTH_TOKEN`), click **Allow**.
4. In a chat, turn on Dump in the tools menu, then ask away. Try the **Plan my day** prompt.

If a calendar connector is also on, Claude fits tasks around your events. Giving a to-do a time
means Dump pings you then. Changing `AUTH_TOKEN` signs Claude out; connect again with the new key.

## How it's built
- `public/` – the app (plain HTML/CSS/JS, installs to the home screen, opens offline)
- `worker/index.js` – Cloudflare Worker: JSON API, cron, serves `public/`
- `worker/claude.js` – the three Claude calls (Claude Haiku 5.5, low effort). If Claude fails,
  the app just carries on (no date, simple fallback for prioritize).
- `worker/push.js` – web push with no libraries (VAPID + aes128gcm)
- `migrations/` – D1 database schema
- `test/` – `npm test`: the app, the Worker and a fresh local database, with Claude mocked
- `worker/static.js` – serves the files in `public/`, which are bundled into the Worker
- `worker/mcp.js`, `worker/oauth.js` – the Claude connector and its login
- Auth: one secret key. You paste it once per device; it stays in that browser.

## Where things stand

Dump v2 is deployed on Cloudflare as the Worker **`dump`** at https://dump.bixjohnson.com.

| Piece | Status |
|---|---|
| D1 database `dump` | Created, schema applied |
| Worker, custom domain, 5-minute cron | Deployed |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` (push) | Set |
| `AUTH_TOKEN` (your login key) | **You set this** (below) |
| `ANTHROPIC_API_KEY` (Claude) | **You set this** (below) |

Until `AUTH_TOKEN` is set, the app shows the key screen and refuses every key. That's on purpose.

## The keys, all in one place

There are five keys. None of them is in this repository, and none should ever be.

| Key | What it does | Where it lives | Who makes it |
|---|---|---|---|
| `AUTH_TOKEN` | Your login key. Paste it into Dump once per device | Infisical → Worker secret, and in each browser you unlocked | You (any long random text) |
| `ANTHROPIC_API_KEY` | Lets Dump call Claude (smart dates, Prioritize, Break it down) | Infisical → Worker secret | You, at console.anthropic.com → API Keys |
| `VAPID_PUBLIC_KEY` | Push notifications, public half. The app reads it from the server | Infisical → Worker secret | Already made (`npm run vapid`) |
| `VAPID_PRIVATE_KEY` | Push notifications, private half. Signs every push | Infisical → Worker secret | Already made, nobody has seen it |
| Cloudflare API token | Lets Claude (or you) run `wrangler deploy` | Cloudflare dashboard → My Profile → API Tokens. A copy is saved in the "dump" cloud environment for Claude sessions | You made it |

### Set your two secrets (on your Mac, about 3 minutes)

All the Worker's secrets live in Infisical, and `npm run deploy` sends them to Cloudflare. Don't set them in the
Cloudflare dashboard: the next deploy would put the Infisical value back, even a leaked one you had replaced.

1. In this folder, run `key AUTH_TOKEN` and paste a long random key at the hidden prompt
   (a password manager's generator is perfect, 30+ characters). Save it in your password manager too.
2. Run `key ANTHROPIC_API_KEY` and paste your Claude API key
   (https://console.anthropic.com → **API Keys** → **Create Key**).
3. Run `npm run deploy`.

### If you need to change or lose a key

- **Forgot `AUTH_TOKEN`, or think someone saw it:** run `key AUTH_TOKEN` with a new value, then
  `npm run deploy`. Every device shows the key screen again; paste the new one. Your list is not affected.
- **New Claude key:** create it at console.anthropic.com, run `key ANTHROPIC_API_KEY`, then `npm run deploy`,
  then delete the old key in the Anthropic console.
- **VAPID keys:** don't change them unless you have to. If you do (`npm run vapid`, save both with `key`,
  then `npm run deploy`), every device has to tap **Turn on reminders** again.
- **Cloudflare token leaked or no longer wanted:** delete it at dash.cloudflare.com → My Profile →
  API Tokens. Also remove it from the "dump" cloud environment (claude.ai/code → environment menu →
  **dump** → Edit → Network secrets). Make a new one the same way if you want to deploy again.

## On each device

- Open https://dump.bixjohnson.com and paste your `AUTH_TOKEN`.
- **iPhone:** Safari → Share → **Add to Home Screen**. Open Dump **from the home screen icon**
  (push only works there on iOS), then tap **Turn on reminders** at the bottom of the To-do list.
  You should get "Reminders are on." right away.
- **Laptop:** tap **Turn on reminders** in the browser.
- **Your old v1 list** lived only in the browser you used it in. Open v2 once in that same browser
  and it's copied up automatically. (A backup stays in that browser under `dump-v1-backup`.)
- **Morning nudge time:** the time box at the bottom of the To-do list. Quiet hours are 10pm to 8am,
  so the earliest it fires is 8:00.

## Deploying changes later

**Easiest:** ask Claude in a cloud session using the **dump** environment. The Cloudflare token is
saved there, so it can run `npx wrangler deploy` for you.

**From your own computer:**
```bash
npm install
```
```bash
npx wrangler login
```
```bash
npm run deploy
```
This also sends the secrets from Infisical `prod`. Deploys never touch your data. The database already exists, so you only run a migration
when a new file appears in `migrations/`:
```bash
npx wrangler d1 migrations apply dump --remote
```

**Logs:** `npx wrangler tail` shows each cron run (`tick ...`) and any Claude or push errors.
Also in the dashboard: Workers & Pages → dump → **Logs**.

**Clean-up (optional):** the old v1 storage, the `dump-files` KV namespace, isn't used any more.
Delete it whenever you like: Storage & Databases → KV.

## Setting it up from scratch (new account)

Only needed if you ever move Dump to a different Cloudflare account.

1. `npx wrangler d1 create dump`, then paste the printed `database_id` into `wrangler.jsonc`.
2. `npx wrangler d1 migrations apply dump --remote`
3. Change the domain in `wrangler.jsonc` (`routes`) if it isn't on bixjohnson.com.
4. `npm run vapid`, then save the two values it printed with `key VAPID_PUBLIC_KEY` and `key VAPID_PRIVATE_KEY`.
   Save your site's address (`https://...`) with `key VAPID_SUBJECT`.
5. Save `AUTH_TOKEN` and `ANTHROPIC_API_KEY` as in "Set your two secrets" above, then `npm run deploy`.

## Run it locally
```bash
npx wrangler d1 migrations apply dump --local
```
```bash
npm run dev
```
`npm run dev` writes `.dev.vars` from Infisical `dev` each time, so don't edit that file. Open http://localhost:8787 and use the
`AUTH_TOKEN` saved there. Trigger the cron by hand at
http://localhost:8787/__scheduled. The Claude parts need `ANTHROPIC_API_KEY` in Infisical `dev`. `.dev.vars` is gitignored;
never commit it.

Tests need no keys and never touch the live database:
```bash
npm test
```

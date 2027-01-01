---
title: Deploy and keys
type: operation
created: 2026-11-27
updated: 2027-01-01
sources:
  - code: README.md
  - code: package.json
  - code: .infisical.yaml
  - code: wrangler.jsonc
  - code: scripts/vapid.mjs
  - code: worker/index.js
verified_at: 0dbd15d
---

The user-facing steps (dashboard clicks, devices, rotating keys) are in the repository
`README.md`. This page holds what an agent needs to deploy without breaking things.
How the app is put together: [[overview]]. Push details: [[reminders]].

## Deploying from a cloud session

Use the cloud environment named **dump**. It has a Cloudflare API token saved as a network secret
for `api.cloudflare.com` (Workers Scripts, Workers Routes on bixjohnson.com, D1, Account Settings).
Run wrangler with placeholders; the proxy swaps in the real token:

`CLOUDFLARE_API_TOKEN=proxy-injected CLOUDFLARE_ACCOUNT_ID=e9bd30b479e4e0b5fd5b0b1ee9dc6367 npx wrangler deploy`

That keeps the values already on the Worker. On the Mac use `npm run deploy`, which also sends the
current values from Infisical `prod`. The first deploy after 2026-12-22 must be that one: it moves
`VAPID_SUBJECT` from a plain var to a secret.

> ⚠️ Don't switch back to Workers Static Assets (an `assets` block in `wrangler.jsonc`). Its upload step uses its own one-time JWT in `Authorization`, which the proxy overwrites with the saved token, and the deploy fails with 401. See [[overview]].

> ⚠️ The D1 schema was applied through the Cloudflare API, with a matching row added to `d1_migrations`. `wrangler d1 migrations apply dump --remote` therefore only runs new files. Never re-run `migrations/0001_init.sql` by hand: it has no `IF NOT EXISTS`.

> ⚠️ Several sessions work on this repo, and `wrangler deploy` ships whatever is checked out. A session that deploys a branch missing another session's merged work silently removes that work from the live app (this happened to the deadline reader on 2026-11-27). Before deploying, merge the latest `origin/main` into your branch, and check `wrangler deployments list` if anything looks missing.

> ⚠️ A new file in `migrations/` must be applied to the live database **before** the deploy that uses it: `wrangler d1 migrations apply dump --remote` (it only runs files not yet in `d1_migrations`). Deploying first means the new code queries a column that doesn't exist yet.

> ⚠️ The Default cloud environment has no Cloudflare token on purpose. Don't add one there; it is shared by all of the user's repos.

## Recovering deleted items

D1 Time Travel keeps 30 days of history, but reading an old state means restoring the live
database in place. The way it was done on 2026-11-27: save the current bookmark
(`GET .../d1/database/<id>/time_travel/bookmark`) and a full `SELECT * FROM items`, restore to
timestamps every 15 minutes (`POST .../time_travel/restore?timestamp=`) and read `items` at each,
then restore to the saved bookmark and check the rows match the backup. Ids seen earlier but
missing now are the deleted items.

> ⚠️ Restoring rewinds the whole live database. Anything written between the first restore and the restore back to the saved bookmark (app edits, the cron's `sent`/`reminded_at` writes) is lost. Ask the user first and tell them not to use the app meanwhile.

> ⚠️ Sampling every 15 minutes misses an item that was added and deleted between two samples.

## Running it locally

`npm install` then `npm run dev` (wrangler on a local D1, `--test-scheduled` so the cron can be
poked by hand). `dev` regenerates the gitignored `.dev.vars` from Infisical first, the same line
allfood and bix-memory use. This folder is linked to its own Infisical project by
`.infisical.yaml`, which holds only a project id and is committed.

> ⚠️ `npm install` refuses the `esbuild`, `workerd` and `fsevents` postinstalls until they are
> approved, and those postinstalls are what download the native binaries. Without them wrangler
> cannot start. `npm install-scripts approve esbuild workerd fsevents` records the approval in
> `allowScripts` in `package.json`, so a fresh clone installs in one go.

> ⚠️ Cloudflare never returns a secret's value, so the five Worker secrets cannot be copied from
> production into Infisical. They have to be typed in once per machine. With Infisical empty,
> `.dev.vars` is written empty and the app still boots and serves, but anything touching Claude or
> push fails locally, and every API call 401s.

> ⚠️ `AUTH_TOKEN` in Infisical must match the key the user's devices already sync with, or local
> dev authenticates but shows none of their data.

> ⚠️ Don't run `npm run vapid` to fill the local VAPID keys. It mints a new pair, and setting that
> pair live breaks every existing push subscription (see the Keys trap below).

## Keys

| Name | Kind | Set by |
|---|---|---|
| `AUTH_TOKEN` | Worker secret | `key AUTH_TOKEN`, then `npm run deploy` |
| `ANTHROPIC_API_KEY` | Worker secret | `key ANTHROPIC_API_KEY`, then `npm run deploy` |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Worker secrets | made by `scripts/vapid.mjs`, set with `wrangler secret bulk` from a temp file that was shredded |
| `VAPID_SUBJECT` | Worker secret (not sensitive) | Infisical |

For local dev the same five secrets come from the Infisical project `dump`
(`673c621d-4379-4065-a44c-b98c13fa7155`), read into `.dev.vars` by `npm run dev`.

> ⚠️ Never print, log, commit or paste a key value. Generate VAPID keys straight into `wrangler secret bulk` from a file in the scratchpad, then delete the file. Ask the user to type `AUTH_TOKEN` and `ANTHROPIC_API_KEY` into the hidden `key` prompt themselves.

> ⚠️ Don't change a secret in the Cloudflare dashboard. The next `npm run deploy` overwrites it with the Infisical value, so a leaked key you replaced there would work again.

> ⚠️ With no `AUTH_TOKEN` set, every API call returns 401 (`worker/index.js` `authed`). That is the safe default, not a bug.

> ⚠️ Changing the VAPID keys breaks every existing push subscription. Each device has to tap Turn on reminders again.

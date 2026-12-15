# Design: take Prioritize (and Break it down) off the paid Claude API

Date: 2026-12-15 · Small change

## Intent and why

Dump's Prioritize button calls the paid Anthropic API on every tap, and Break it
down calls it on every use. Both can be served either by plain logic in the Worker
or by Claude in chat through the connector (which runs on Bix's subscription, at no
per-call cost). Paying per tap for either one is the thing being removed.

## Goals

- Tapping Prioritize never costs money and never waits on a network call.
- Steps still get written by Claude when Bix wants that, through the connector.
- The app looks the same whichever source filled the Today card or the checklist.

## Non-goals

- No new settings, toggles or "use AI" switch (Dump's standing scope rule).
- No Workers AI binding. A small free model would be a step down from Haiku and is
  not needed once the local sort and the connector cover the two features.
- Smart add keeps its API call (with the existing `worker/dates.js` fallback), and
  so does the one-time size backfill.

## Anti-goals

- Prioritize quietly getting worse without Bix noticing: the local sort has to be
  good enough to tap every day, not just a crash fallback.

## Constraints

- Steps are already writable through the connector (`update_item`, `steps`), so no
  new MCP tool is needed.
- `ANTHROPIC_API_KEY` stays a secret in Cloudflare and in Infisical for smart add.

## Approaches considered

1. **Workers AI first, paid API as last resort.** Keeps a model in the loop for
   free-ish, but adds a binding, a second prompt path and a worse model, for a job
   a sort does well. Rejected.
2. **Keep the API but only call it on hard lists** (nothing due, everything the same
   age). Two code paths and an unpredictable bill, for a rare case. Rejected.
3. **Local sort in the app, Claude in chat for the thoughtful version.** Chosen:
   one path, no cost, instant, and the connector already writes into the same views.

## The design

**Prioritize.** `makePick` no longer calls `prioritize()`. The pick comes from a
local ranker (moved out of `worker/index.js` into `worker/pick.js`): overdue first,
then due today, then by how long it has been sitting, with energy as a tiebreaker —
low energy prefers `quick`, then `medium`; high energy lets a `big` one lead. Each
pick keeps a short plain `why` and #1 keeps a first step. `prioritize()` and its
prompt come out of `worker/claude.js`.

**Break it down.** `POST /items/:id/steps` and `breakDown()` are removed. The app's
"Break it down" / "Break into steps" button stays where it is, but instead of calling
the server it opens a small inline box where Bix types steps, one per line, saved
through the existing `PATCH /items/:id` `steps` path. *(Claude's call, not Bix's:
removing the button outright would leave goals with no in-app way to get a checklist
and would make the Long term hint wrong.)* Claude in chat fills the same checklist
with `update_item`.

**Left to the builder:** the exact energy weighting and the wording of the `why`
lines; the markup of the inline steps box, following the existing editor styling.

## Verification

- `worker/claude.js` exports `smartParse` only.
- No remaining reference to `ANTHROPIC_API_KEY` on the Prioritize or steps paths.
- Prioritize returns a sensible top 3 with no key set at all.
- Typing steps into the inline box persists them and renders the checklist.

# clanker-bot

A self-hosted Discord bot for an ESP32 firmware community: moderation, verification, ticketing, and support helpers. Built as a config-driven modular monolith: everything is toggleable per-guild at runtime, nothing is hardcoded.

## Features

- **Moderation**: `/mod warn|note|timeout|untimeout|kick|ban|unban|purge|history|clearhistory`; reason-required, role-hierarchy-safe, 28-day timeout cap. Every action is recorded in the user's **history** (`/mod history @user`). `/mod purge` bulk-deletes recent messages (by user / bots / links / attachments). `/mod ban` can wipe up to 7 days of the target's messages.
- **Temp-bans**: `/mod ban … duration:7d` auto-expires via a durable scheduler (survives restarts).
- **Automod**: a rule engine checked on new **and edited** messages (staff + verify-channel exempt; ticket channels exempt by default, toggleable): flood, duplicate spam, mention limit + `@everyone`/`@here`, invites (all hosts), links (with a domain allowlist), a word/phrase blocklist, caps, and executable attachments (checked on messages with no text too). Each hit deletes + records a **violation**; accumulated violations within a memory window **escalate**: timeout / kick / ban at configurable thresholds.
- **Audit logging**. To a member-log: message edits/deletes/bulk-deletes, joins/leaves, nickname & role changes, and (optionally) channel/role create/delete/edit. To a mod-log: bot actions, ticket open/close and staff changes, docs answers/searches and support button actions, config changes, tag edits and `/say` posts, plus **manual** bans/unbans/kicks/timeouts done outside the bot, attributed with *who + why* from the audit-log stream (deduped against the bot's actions; kicks are distinguished from plain leaves). Per-group toggles in `/config` → Logging (including support/docs events). Needs **View Audit Log** for attribution.
- **Verification**: OCR-resistant image captcha entered by typing the code (DM on join, `/verify me` self-serve, or a `/verify panel` button) → grants a configured role. A bot-owned verify channel is auto-scrubbed; per-verify alt-detection flags (young account, implausibly fast solve, DM bounce). Mods can `/verify user` someone manually.
- **Join guards**: assess every joiner and take one configured action (off/flag/kick/ban): account-age gate, a username/nickname **blocklist** (substring or `/regex/`, re-checked on nickname change), and a no-avatar flag. Optionally DMs a removed user why. Won't act above the bot's role, the owner, or without permission (downgrades to a flag).
- **Honeypot**: a trap channel (`/honeypot panel` posts the warning): anyone who posts there gets one configured action (off/flag/kick/ban), a configurable message wipe, and a mod-log ping. Aimed at compromised accounts that spray every channel, including the image-only posts automod skips. Fails closed on member resolution, exempts the owner/staff/configured roles, and collapses a burst into one action.
- **Scam defence (inside automod)**: for compromised accounts the join gates (already-verified members) don't cover. Automod runs two **confirmed-bad** rules that act at once (not on the accumulating ladder): a **known scam signature match** (domains + image SHA-256/`size:w:h` fingerprints, checked in content, embeds, filenames and bare-domain form) and a **cross-channel spray** detector (near-identical content across N channels, sees image-only posts). Each takes one configured action (off/flag/delete/timeout/kick/ban). The signature list **self-seeds** from confirmed honeypot hits (its only automated writer), and staff can add samples with `/mod scamseed` (a message link/ID, a domain, or an uploaded image) or the right-click **Seed scam signature** menu; entries carry a TTL and a one-click "not a scam" correction. Punishment magnitudes (timeout length, message wipe) come from the shared Moderation settings, so an auto-kick wipes recent messages just like an auto-ban.
- **Tickets**: `/ticket panel` → button asks for a description first, or `/ticket open` skips the button (staff can open one *for* a member, who then owns it); the description is optional either way. With docs search on, the description is answered from the site's Help answer API before the check, showing matching Help answers with **This solved it** and **Still need help** buttons; the docs shown are carried into the ticket opener and the mod-log. Add/remove members, safe close (confirm + reason), per-user open limit, a configurable **minimum description** so nobody opens a ticket saying "it broke" (enforced on the modal, the slash command and as a word count on submit), optional inactivity auto-close that `/ticket hold` exempts a single ticket from, and auto-close when the opener leaves the server (on by default). Opens, closes, panels, holds, member changes, check overrides and transcript views are logged to the mod-log; on close a **.zip** (transcript + posted images) is saved there and DM'd to the opener, and `/ticket transcript <n>` fetches any past ticket's saved transcript.
- **Ticket intelligence check**: an optional gate in front of ticket creation, after the description and the docs screen when docs search is on, for when too many tickets come from people who won't read. It asks a few multiple-choice questions **generated fresh every time**, from two categories that take turns so an enabled one always comes up: **reasoning** (sequences, inverse proportion, syllogisms, ordering, multi-step arithmetic, letter indexing, table ratios, inclusion-exclusion) and **English** (subject-verb agreement, the their/there and its/it's confusions, spelling, plurals, and what an instruction actually tells you to do). Nothing in either category needs any ESP32 or electronics knowledge, deliberately: a beginner with a real first-day problem should not read the gate as "you must already know this to get help". Domain-specific questions are what a future category is for. Wrong options are drawn from the specific mistake each question is built around, and a test holds every generator to answers that cannot be picked out by length: a question the wordiest option always wins is a question that tests nothing. Each quiz carries at most one slow family (sequences and inclusion-exclusion are marked hard), so a short check can't be made of three of them. Fail and you get the configured failure message, the correct answer and a one-line explanation for each question missed, any docs shown before the check, plus a cooldown that doubles with each failure in a row (capped at a day), so the gate cannot be ground down by repetition; running out of time counts as a failure, so reading the questions and walking away doesn't hand out a free reroll. Each finished run adds one correct/total count per question family (no member ID) and `/ticket stats` shows the totals to staff. Which question categories are in play, how many are asked, how many must be right, the time limit and your own intro text are all settings; a pass stays good for a configurable number of days, staff and chosen roles are exempt, failures are reported to the mod-log with what was answered, and `/ticket check @user` clears or grants someone's state when the gate gets it wrong. Off by default.
- **Docs search**: `/search query:<text>` searches the site's full `POST /api/search` index (Help, pages, API, functions, releases, devices) and shows the matching entries as an ephemeral message. `/ask question:<text>` sends the question to `POST /api/answer`, which reranks Help answers with a cross-encoder and gates them on confidence, and shows the matching answers (with **This solved it** and **Still need help** buttons) or the no-match screen; the same answer screen opens from the **Search docs** button in `#help`, `#start-here` and the ticket panel. A chat message that @mentions Clanker or replies to it gets a public docs answer when the gate is confident, or the public no-match screen with the Help page link and the ticket-channel footer when nothing matches or the lookup fails; when a helper mentions Clanker in a reply to another member's message, the referenced message is answered and the asker is mentioned. The message context menu **Search docs** gives helpers an ephemeral answer with **Post to channel**, and staff can **Open ticket for author**. Public prompts stay button-free and end with a link to the ticket channel; ephemeral docs screens keep their buttons. The bot's status points at @mentions, `/ask` and `/search`, and the help, start-here and rules posts, ticket panel and device-reports topic point at the same options. Support activity is also posted to the mod-log (toggle under Logging); aggregate counters in `support_stats` hold no member ID. Off by default.
- **Support helpers**: `/tag` canned answers for common questions.
- **Server as code**: a server described in `servers/<name>/index.ts` (settings, roles, channels and permissions, onboarding, Discord AutoMod rules, bot-owned posts (text or embeds) and panels, retired channels copied into another before they go, and the bot's `/config` settings), named by key, never by id, so one spec can build any number of servers. `/server plan` shows exactly what applying it would change, flagging anything that widens who can see or do something and any deletion; the **Apply** button runs that plan and refuses if the server changed since it was shown. Owner only. See [Server as code](#server-as-code).
- **Announcements**: what's posted in an announcement channel the spec marks is published to servers following it, release posts included. A silent post stays in the channel.
- **Device feed**: every 10 minutes, devices new or changed on the site's Devices list (owners' reports, and what the usage stats saw on 2 or more boxes) are posted in a configured channel, an embed a verdict, Unsupported first. The first read posts the whole list, silently.
- **Comparison**: a few of the site's benchmarks for stock and Medius in one embed, with each box's defects and a link to every area's results, posted silently in a configured channel and edited when the results change. Read every 10 minutes.
- **Privacy**: `/privacy` links the privacy policy and says how to have data copied or deleted; `/mod export` posts a member a file of everything the bot holds on them, in their ticket; `/mod forget` deletes everything the bot holds on a member (cases, tickets and transcripts, check results, captchas, scheduled actions except a pending unban, the bot's log posts naming them and its DMs to them). Retention settings delete moderation history, closed tickets and member-log posts once they age out, hourly.

All automod (including scam) / verification / guard / honeypot features **default OFF** and are enabled via `/config`.

## Stack

TypeScript on **Bun** · **discord.js v14** · raw **`bun:sqlite`** (single `schema.sql`, no ORM) · Docker + Compose · GitHub Actions → GHCR. Captcha rendering via `@resvg/resvg-wasm` + a bundled font (no native modules).

## Quick start

```bash
bun install
cp .env.example .env      # fill in DISCORD_TOKEN, DISCORD_APPLICATION_ID, DISCORD_GUILD_ID
bun run start             # schema is applied automatically on startup
```

Dev with hot reload: `bun run dev`.

## Deploy (Docker / Podman)

The image publishes to `ghcr.io/k4hvh/clanker-bot:latest` on every push to `master`.

```bash
# Build + run locally from the repo:
docker compose up -d --build      # or: podman compose up -d --build

# Or pull the published image (needs a GHCR login if the package is private):
docker compose pull && docker compose up -d
```

The SQLite database lives on the `./data` bind-mount and persists across redeploys. `restart: unless-stopped` keeps the bot up.

## Configuration

Run **`/config`** (requires Manage Server) to open an interactive settings panel, a Components-V2 message you drive with dropdowns and buttons. Pick a category from the top dropdown, then flip toggles, choose channels/roles from native pickers, or edit numbers/text in a popup. Roles, channels and question categories are chosen from native Discord pickers (multi-select where the setting holds a list), never typed in as IDs. Changes apply instantly, and every setting is defined once in a registry (`src/lib/config.ts`), so adding one is a single entry.

**Categories** (102 settings): Moderation · Logging · Automod · Automod Actions · Automod Attachments · Automod Scam · Automod Scam Seeding · Guards · Verification · Tickets · Ticket Closing · Ticket Check · Ticket Check Results · Docs Search · Memes · Honeypot · Privacy · Device Feed · Comparison: covering the shared punishment magnitudes (DM-on-action, one auto-timeout length, one auto-wipe window used by kicks and bans alike), log channels + per-group logging toggles, the automod content filters + flood/escalation ladder, the two confirmed-bad scam rules and the signature-seeding subsystem, the join guards (age gate + name blocklist + no-avatar, each with an off/flag/kick/ban action), the verify channel + captcha tuning, ticket setup and closing, the reasoning check that can gate it and what passing or failing it means, the docs search and answer endpoints, result count and support-event logs, the @-mention meme commands, the honeypot trap channel, retention, and the device/comparison feeds. Every setting shows an inline description in the panel.

The footer has **Export** (download your config as JSON), **Import** (upload a JSON to restore/migrate, validated against the registry), and **Reset** (revert everything to defaults, behind a confirm). Everything risky defaults OFF. The panel expires ~15 min after your last interaction, just re-run `/config`.

## Commands

Commands follow one pattern: `/<feature> <action>` (see `src/core/command.ts`):

`/config` (settings panel) · `/server plan|adopt` · `/privacy` · `/ask` · `/search` · `/mod warn|note|timeout|untimeout|kick|ban|unban|purge|history|clearhistory|forget|scamseed|scamforget` · `/verify me|panel|user` · `/ticket panel|open|close|hold|add|remove|transcript|check|stats` · `/tag get|list|set|delete` · `/honeypot panel` · `/say` (+ right-click → **Reply as bot** / **Seed scam signature** / **Search docs**)

## Server as code

A spec is a `defineServer({...})` in `servers/<name>/index.ts`, with any posts as Markdown files beside it. Every spec in `src/server/specs.ts` is validated by `bun test`, so a misspelt key fails the build. Keys bind to live objects through a per-server state table: a key with no state binds to the one live object of that kind and name (two with one name stop that key with a manual step), so a spec adopts an existing server and builds an empty one alike. Things the spec doesn't name are left alone and listed as unmanaged.

- **Production:** change the spec, merge, redeploy, then `/server plan` in the server and press **Apply**. `/server plan deletions:true` also deletes what the spec no longer lists.
- **A new server from a spec:** invite the bot with Administrator, move its role to the top, run `/server plan spec:<name>`, press **Apply**.
- **A spec from a server:** `/server adopt` attaches one matching the server and the bot's settings.
- **From a checkout** (bot token from `.env`, a local database for state):

```bash
bun run server plan  --guild <id> --spec medius     # read only: prints the plan
bun run server apply --guild <test-id> --spec medius # refuses DISCORD_GUILD_ID
bun run server adopt --guild <id> --name medius > servers/medius/index.ts
```

Never run `src/index.ts` from a checkout holding the production token: it logs in as the bot and registers its commands in the production server.

## Development

```bash
bun test              # unit tests (in-memory SQLite)
bun run typecheck     # tsc --noEmit
```

Layout: `src/core/` (framework), `src/db/` (connection + one query file per table), `src/lib/` (shared logic), `src/modules/` (features). The database schema is `schema.sql` at the repo root, edit it directly (tables use `CREATE TABLE IF NOT EXISTS`; in dev, delete the SQLite file to pick up changes).

## Roadmap

Done: moderation, automod (incl. scam defence + seeding), verification, tickets, tags, memes, honeypot, server as code, privacy. Next: self-assign role menus, then commerce (Stripe → license keys + gated firmware downloads). Each feature gets a deep-pass refinement of its behaviours and controls.

# Fleet deployment

"Fleet mode" runs many independent Bluesky bots out of a single Node process,
instead of one `docker-compose.yml` per bot (the original, still-supported
single-bot mode described in the main README). It's a separate entry point
under `fleet/`, started with `yarn fleet` (`tsx ./fleet/runFleet.ts`) rather
than `yarn start` (`tsx ./app/index.ts`). The two modes share the same
Dockerfile and image - only the container's `command:` differs.

## Architecture, briefly

- **`fleet/runFleet.ts`** is the entry point. It acquires a PID lock, loads
  fleet-wide and per-bot config via `fleet/configLoader.ts`
  (`loadFleet(configRoot, secretsFilePath, dataRoot)`), builds a
  `SharedLimiters` instance, and hands everything to an `AuthCoordinator`.
- **`AuthCoordinator`** (`fleet/authCoordinator.ts`) activates bots one at a
  time, waiting `staggerSeconds` (from `<configRoot>/fleet.json`) between each
  login, instead of logging every bot in at once. A bot that fails to
  activate is recorded as a failure and skipped - it does not stop the rest
  of the fleet from starting. On shutdown it aborts any in-progress stagger
  wait and shuts down all active workers in parallel, bounded by a timeout.
- **`BotStore`** (`fleet/botStore.ts`) replaces the legacy flat files
  (`last.txt` / `db.txt` / `persist.json`) with one SQLite database per bot
  (`node:sqlite`'s `DatabaseSync`), at `<dataRoot>/bots/<botId>/state.sqlite`.
  It holds four tables: `session` (the atproto session), `cursor` (last seen
  item date), `seen_items` (dedup), and `queue_items` (the post queue, with a
  `status` column). A second `BotStore` instance also exists per shared
  Bluesky identity, at `<dataRoot>/identities/<identifier>.sqlite`, used only
  for its `seen_items` table - the other three tables are created but unused
  for this instance - holding the cross-bot duplicate-detection state for bot
  configs that share one Bluesky account.
- **`SharedLimiters`** (`fleet/sharedLimiters.ts`) is fleet-wide, not
  per-bot: a concurrency limiter for Open Graph scraping
  (`maxConcurrentOpenGraphFetches`) and image processing
  (`maxConcurrentImageJobs`), plus a shared `httpTimeoutMs`,
  `feedFetchTimeoutMs` and `maxImageDownloadBytes`, all read from `<configRoot>/fleet.json`. This
  keeps N bots polling concurrently from each spawning unbounded scraping/
  image work.

- **Health check**: the fleet daemon exposes the same `/health` HTTP endpoint
  (`app/utils/healthHandler.ts`, port `HEALTH_CHECK_PORT`, default `8080`) as
  single-bot mode. It reports `ready: true` once `AuthCoordinator` has
  finished its startup activation pass, and refreshes its liveness timestamp
  every 60 seconds for as long as the fleet's operations runtime keeps
  running - this is a process-liveness signal (is the fleet ticking), not a
  per-bot posting-success signal.

Per-bot config lives at `<configRoot>/bots/<botId>/{bot.json,config.json}`
(see `config.example/bots/*` for the shape). App passwords are never stored
in `bot.json` - each bot's `secretKey` is looked up in a separate secrets
JSON file (`FLEET_SECRETS_PATH`, default `./config.example/secrets/bsky-fleet.json`
when running locally, keyed by bot id).

This is a summary, not the full picture - see `CLAUDE.md` in the repo root
for the rest of the fleet's conventions and per-file detail (dedup key
derivation, the scheduler/freshness policy, benchmark harness, etc.). Note
that `CLAUDE.md` is gitignored and machine-local; if you don't have one, run
Claude Code's `/init` or write your own rather than assuming this document
duplicates it.

## Fleet Configuration

Fleet-wide configuration lives at `<configRoot>/fleet.json` (see
`config.example/fleet.json` for the complete structure).

### `staggerSeconds`

**Type:** `number`  
**Default:** `15`  
**Range:** `0.002` (7.2 seconds) to any positive value

Seconds to wait between activating each bot during fleet startup. Bots are
activated sequentially, one at a time, with this delay between each login
attempt.

**Why stagger is needed:** Bluesky enforces authentication rate limits from the
same IP address. Attempting to log in too many bots simultaneously will trigger
rate limiting and cause activation failures.

**Choosing a value:**
- **Too fast** (< 10s): Risk hitting Bluesky's auth rate limit, especially with
  large fleets (50+ bots)
- **Recommended** (15s): Safe for most fleet sizes, balances startup time with
  rate limit safety
- **Conservative** (30s+): Safest for very large fleets or shared IP environments

**Startup time examples:**
- 10 bots at 15s stagger = 2.5 minutes
- 59 bots at 15s stagger = 14.75 minutes
- 100 bots at 15s stagger = 24.75 minutes

A bot that fails to activate is logged and skipped - it does not block the rest
of the fleet from starting.

### `runIntervalSeconds`

**Type:** `number`  
**Default:** `60`

How often (in seconds) each bot's polling and queue-processing operations run.

### `freshness`

Controls how the fleet handles catching up on missed items.

- `maxCatchupItems`: Maximum number of items to process when a feed has many
  new items after downtime
- `maxItemAgeMinutes`: Ignore feed items older than this (in minutes)

An item's age is normally measured from the date in the feed, and an item dated before the
newest one the bot already posted (its cursor) is skipped. That fails for feeds whose dates are
unusable: every item dated midnight (so only items seen within `maxItemAgeMinutes` of midnight
post), or a FreshRSS folder of several feeds whose items arrive out of date order. For such a bot,
set in its own `config.json`:

    "freshnessFrom": "firstSeen"

The bot then measures age from when it first saw the item, and no longer compares against its
cursor. On its first poll in this mode it records everything the feed already lists without
posting it (logged as `firstSeen: recorded N item(s) already in the feed, not posted`), so only
items that appear later are posted. `maxCatchupItems` still caps a poll after downtime. Each item
is taken at most once: the bot keeps a permanent record of every item it queued. The default,
`"itemDate"`, is the behavior described above. Like any `config.json` change, it applies without a
restart.

To put a content warning on every post of a bot (for example war footage), list Bluesky self-labels
in its `config.json`:

    "labels": ["graphic-media"]

Allowed values are `graphic-media`, `nudity`, `sexual`, and `porn`. Bluesky apps then hide or blur the
post's media according to each viewer's moderation settings. Any other value is a config error (the
bot keeps its previous config), so a typo never posts unlabelled.

### `sharedLimiters`

Fleet-wide concurrency limits to prevent resource exhaustion when many bots are
active simultaneously.

- `maxConcurrentOpenGraphFetches`: Max concurrent Open Graph scrapes across all bots
- `maxConcurrentImageJobs`: Max concurrent image download/processing jobs across all bots
- `maxImageDownloadBytes`: Maximum size (in bytes) for image downloads (default: 10MB)
- `httpTimeoutMs`: HTTP request timeout in milliseconds for Open Graph, card service, YouTube
  oEmbed and image fetches
- `feedFetchTimeoutMs`: HTTP request timeout in milliseconds for the feed fetch itself (default:
  `30000`). Kept apart from `httpTimeoutMs` because some feeds, such as FreshRSS user queries,
  take more than 10 seconds to answer. Must be a positive integer; any other value stops the
  fleet at startup with a config error. Changing it needs a fleet restart.

### `perBotQueueMaxLength`

**Type:** `number`  
**Default:** `500`

Maximum number of items that can be queued per bot. When this limit is reached,
older queued items may be dropped.

### `cardServiceFallback`

**Type:** `boolean`  
**Default:** `true`

Some publishers refuse the bot's own fetch of an article page (HTTP 403) while serving
Bluesky's card service, so their link cards would go out without a thumbnail. As a last
resort, a bot then asks Bluesky's card service (`cardyb.bsky.app`, what the Bluesky app uses
when a link is pasted): when the page fetch fails it takes the service's title, description and
image; when the page loads but no image was found (feed image, page tags, YouTube thumbnail) it
takes only the image; and at post time it retries with the service's image if the stored image
won't download. When it is asked anyway and the feed's own image is under 600 px wide or has
no declared width, its image joins the page's `og:image` as a sharper alternative tried at
post time. The card always links to the feed's own link. The service is only asked in
those cases, shares the Open Graph concurrency limit, and any failure leaves the card as it
would have been. Set `false` to turn it off fleet-wide (needs a fleet restart).

**Example `fleet.json`:**

```json
{
  "staggerSeconds": 15,
  "runIntervalSeconds": 60,
  "freshness": {
    "maxCatchupItems": 5,
    "maxItemAgeMinutes": 120
  },
  "sharedLimiters": {
    "maxConcurrentOpenGraphFetches": 6,
    "maxConcurrentImageJobs": 2,
    "maxImageDownloadBytes": 10000000,
    "httpTimeoutMs": 10000,
    "feedFetchTimeoutMs": 30000
  },
  "perBotQueueMaxLength": 500
}
```

## Operations visibility

Set `FLEET_LOG_LEVEL` to `summary`, `verbose`, or `debug` to choose the
fleet-wide startup log level. It defaults to `summary`.

- `summary` records lifecycle, activation and configuration failures, feed
  failure/recovery transitions, rate-limit, image-upload deferral,
  uncertain-post, and unexpected posting events, plus one aggregate interval
  summary every five minutes. It omits per-item queue, post, duplicate, and
  Open Graph lines.
  - The five-minute summary names the bots whose feed is failing, at most 10
    then `+N more`: `· 2 feeds failing (bot-a, bot-b) ·`.
  - A feed that stays down also logs `Feed still failing after <n> polls
    (<category>)` once an hour, after its first `Feed unavailable (<category>)`
    line, until it recovers. Neither line includes the feed URL.
  - An item the bot's template can't be built from (it uses `$title` or
    `$link` and the item has none) is skipped before any Open Graph fetch and
    logged once: `Skipping item without a title: <host and path of the item
    link>` (never the query string). The bot then skips that item silently on
    later polls, for as long as its seen records are kept (96 hours). Another
    bot sharing the account can still post it, if its own template doesn't
    need that field. If the source later fixes the item, it still stays
    skipped until those seen records are pruned (up to 96 hours).
- `verbose` includes `summary` and adds queued, duplicate, policy-skipped,
  successful-post, Open Graph fallback, and pushed-notification events.
- `debug` includes `verbose` and adds sanitized external error detail and stack
  traces, transient durations, and shared-limiter wait/acquire/release
  activity. Credential-bearing URL userinfo, Authorization/Bearer material,
  and secret-like password, app-password, token, access, refresh, session, and
  secret values are redacted. **Treat debug output as private:** it may still
  contain feed URLs, titles, and post text.

The fleet writes a private status snapshot at
`<FLEET_DATA_ROOT>/status.json`; it writes temporary log overrides at
`<FLEET_DATA_ROOT>/log-overrides.json`. Both files use mode `0600`. Status
counters are process-lifetime values and reset when the fleet restarts.

Use the aggregate status view, or include safe per-bot facts with `--bots`:

```bash
yarn fleet:status
yarn fleet:status --bots
```

A feed in `failing` state describes that upstream feed's latest poll; it is
not by itself a fleet-wide failure. Open Graph RSS fallback is counted
separately and can still result in a successful post.

A blob/image upload failure happens before record creation. It is reported as
a non-rate-limit deferral: the row remains queued, the current drain stops,
and the existing scheduler deadline defers another attempt for 30 seconds.
Actual 429/504 rate-limit handling remains separate.

Status staleness applies to every last-reported phase, including `stopping`.
For a stale snapshot or a final `stopping` snapshot, displayed uptime is capped
at the last heartbeat rather than increasing after the process stopped.

Use temporary per-bot overrides when investigating one bot:

```bash
yarn fleet:log set <bot-id> summary|verbose|debug --for <positive duration>
yarn fleet:log set <bot-id> debug --for 15m
yarn fleet:log set <bot-id> verbose --for 30m
yarn fleet:log list
yarn fleet:log clear <bot-id>
```

The `set` duration must be a positive whole number followed by `s`, `m`, or
`h` (for example, `15m` or `30m`).

Overrides expire automatically and return that bot to `FLEET_LOG_LEVEL`.
Every command validates the document structure first, prunes expired entries,
then checks active entries against bot IDs from the current `status.json`.
Entries for a bot that is no longer in `status.json` (removed or disabled,
including at runtime by a config reload) are ignored, so the other bots'
overrides keep working; `clear <removed-bot>` still removes such a leftover
entry. `list` uses the same status-backed authority and never treats document
keys as bot authority.

Malformed JSON or validation content produces one retained-state warning.
Operational filesystem failures (for example permissions or a directory at
the override path) remain distinct and produce the runtime's safe observation
warning plus sanitized debug detail.

The log CLI only reads status and override data, or changes the override
document; it does not restart the fleet, reload configuration, or control
processes.

### Reply/mention/quote notifications

Set `NTFY_URL` to a full ntfy topic URL (for example
`https://ntfy.rmendes.net/skyfleet`) to get a push notification on your phone
whenever any fleet account receives a reply, @-mention, or quote-post on
Bluesky. Each account's notifications are checked once every 5 minutes, staggered
the same way bot activation already is, using its existing authenticated
session - no extra login or credential handling. When several bot configs post
to one account, only one of them checks; if it stops, a sibling that is still
running takes over on its next check.

Each notification is sent once, ever - the record of already-sent notification
URIs is kept per account (`identities/<account>.sqlite`), so neither a fleet
restart nor a sibling taking over resends anything. A failed push (network error, ntfy
unreachable) is retried on the next 5-minute check rather than lost.

The push itself: title `New {reply|mention|quote} on @{bot's handle}`, body
`{replier's handle}: "{their text, truncated}"`, tagged with an emoji
matching the type (speech balloon / loudspeaker / repeat), tapping it opens
the new reply/mention/quote directly, and - when there's a specific post it's
about - a second button opens that original post. At `FLEET_LOG_LEVEL=verbose`
or higher, each push also logs a `NOTIFY` line
(`Pushed notification (reply from @handle)`); nothing is logged at `summary`
for a successful push, only for a rate limit or a send failure.

Only the first bot config for a given Bluesky identity actually checks and pushes - if several
bot configs share one identity (some do; see the identity-dedup design doc), the others stay
inert for this feature, so a shared account's replies aren't pushed once per config. A
notification older than 24 hours when first seen is deliberately never pushed at all, even the
first time `NTFY_URL` is enabled - recent enough to matter for a same-day response is the bar,
not "found it eventually."

`NTFY_URL` is entirely optional. Leave it unset and fleet posting behaves
identically; nothing in the posting pipeline depends on it.

In `DRY_RUN` mode, notifications are still checked and logged (at `verbose`, prefixed
`[dry-run] would push notification (...)`), but never actually pushed to ntfy and never
recorded as sent - so a later real run still pushes them for real. This matters if a staging
fleet shares the same `NTFY_URL` as production: without `DRY_RUN=true` on the staging side,
you'd get duplicate real pushes for the same replies.

A public ntfy topic (e.g. `ntfy.sh/<name>`) is writable and readable by anyone who guesses its
name, and reply text flows into the push body - set `NTFY_TOKEN` to an ntfy access token
(`tk_...`, sent as `Authorization: Bearer <token>`) for a topic that requires auth, or at
minimum pick a private, hard-to-guess topic name rather than a short/predictable one. Like
`NTFY_URL`, `NTFY_TOKEN` is optional - omit it for a topic that allows unauthenticated
publishing.

## Changing one bot without restarting the fleet

The fleet checks `config/bots/` every 10 seconds and applies changes to individual bots. Checking
starts once every bot has activated after a fleet start (`Config reload active` in the logs);
an edit made during startup is applied then, not lost.

- **Edit** a bot's `bot.json` or `config.json`, or rotate its secret: that bot restarts with the
  new config. Nothing else is touched. Its queue, cursor, dedup history, and session are kept.
- **Add** a bot directory, or set `"enabled": true`: the bot starts.
- **Set `"enabled": false`** or remove the directory: the bot stops. (A directory has to be missing
  on two checks in a row before its bot stops, so a `git pull` or editor save can't stop it.)

A bad edit never takes a bot down: invalid JSON or a missing secret is logged
(`[CONFIG] <bot> reload rejected: ...`) and the bot keeps running its previous config. If the new
config fails to start (for example a rejected password), the previous config is started again.

To force a reload without editing anything:

    docker exec bsky-rss-fleet node --import tsx fleet/reloadControl.ts <bot-id>
    docker exec bsky-rss-fleet node --import tsx fleet/reloadControl.ts --all

For a local or non-Docker run, from the repository (with the same `FLEET_DATA_ROOT` as the fleet):

    yarn fleet:reload <bot-id>
    yarn fleet:reload --all

A reload restarts the bot the same way a full restart does, so its pacing state (post spacing
and any rate-limit wait) starts fresh. Changing a bot's `"identifier"` logs it in again with its
password: the stored session belongs to the old account and is not reused.

The outcome appears in the logs and in `yarn fleet:status` (`configLoadedAt`, `lastConfigOutcome`).
`fleet.json` and environment variables still need a full restart.

## Broadcast messages

`fleet/broadcast.ts` posts the same maintenance/support message and link to every fleet account
at once - for something like "we're aware of an issue with X feed" or "brief downtime expected
tonight." It reads its message from environment variables, not from editing the tracked
TypeScript file directly - copy the example wrapper script once, edit your real message into
your own untracked copy, and run that from then on:

```bash
cp fleet/broadcast.sh.example fleet/broadcast.sh   # one-time - fleet/broadcast.sh is gitignored
chmod +x fleet/broadcast.sh
$EDITOR fleet/broadcast.sh   # set BROADCAST_MESSAGE, BROADCAST_LINK, and the FLEET_* paths

fleet/broadcast.sh              # preview, then asks you to type BROADCAST to confirm
fleet/broadcast.sh --dry-run    # preview only, never writes anything
fleet/broadcast.sh --yes        # skips the confirmation prompt
```

`fleet/broadcast.sh` is your own file (gitignored, never committed) - edit `BROADCAST_MESSAGE`/
`BROADCAST_LINK` directly in it each time, instead of touching `fleet/broadcast.ts`. `git pull`
in this checkout only ever updates the script's logic, never your message text, so there's
nothing to reconcile before pulling an update. `BROADCAST_EXCLUDE_BOT_IDS` is a comma-separated
list of bot IDs to skip (blank targets every configured bot). Running `fleet/broadcast.ts`
directly without these env vars set refuses to run, with a message pointing at this file.

### Running it against a real deployment

Production runs from a pulled image with no source checkout (see the main `README.md`'s "Docker
(Recommended for self-hosting)" section) - this script needs a real TypeScript checkout to edit
and run, so keep a
separate git clone of this repo on the deployment host purely for running admin scripts like
this one. It doesn't replace or interfere with the docker-compose deployment; it just needs to
point at the same `config`/`secrets`/`data` directories the running container already mounts:

```bash
# One-time setup on the deployment host:
git clone https://github.com/rmdes/bsky.rss.git ~/bsky.rss-admin
cd ~/bsky.rss-admin
npm install   # or yarn install, if this host has yarn/corepack set up
cp fleet/broadcast.sh.example fleet/broadcast.sh
chmod +x fleet/broadcast.sh
# Edit fleet/broadcast.sh: BROADCAST_MESSAGE/BROADCAST_LINK, and the FLEET_CONFIG_ROOT/
# FLEET_SECRETS_PATH/FLEET_DATA_ROOT defaults for this specific deployment (see below) -
# once set correctly here, you won't need to re-set them for future broadcasts.

# Before each broadcast: pull the latest script (never touches your fleet/broadcast.sh),
# edit BROADCAST_MESSAGE/BROADCAST_LINK in it, then run it:
git pull
fleet/broadcast.sh
```

**Getting `FLEET_DATA_ROOT` right matters - the container's env var and the host path are not
the same string.** Check the running deployment's `docker-compose.yml` for its actual
`FLEET_DATA_ROOT` value (e.g. `/build/data/fleet` - note the `/fleet` suffix many deployments
have) and its volume mount (e.g. `./data:/build/data`), then combine them for the host-side
path (`<host dir>/data/fleet`, not just `<host dir>/data`). A wrong path here used to fail
silently - `BotStore` would create a brand-new empty database at the wrong location and the
script would report success. `hasExistingDatabase` now refuses to write when the target
database doesn't already exist (a bot in an actively-running fleet always has one), so a wrong
path now shows up as `Failed`, not a false "Enqueued."

This writes directly into the same SQLite files the already-running fleet container reads (WAL
mode already handles concurrent access safely) - no container restart or `docker exec` needed.

It doesn't post anything itself - it writes one row into each target bot's existing queue
(the same `queue_items` table and `BotStore.enqueue()` method regular RSS items use), and that
bot's already-running fleet process posts it on its own next drain tick, at its own
already-tuned pace. This means the fleet process needs to actually be running for the broadcast
to go out, and posting isn't instant - expect it within each bot's normal drain interval, not
immediately when the script exits. `DRY_RUN=true` on the fleet container is respected exactly
like any other post (logged, not actually published), with no special-casing needed here.

Re-running the script with the exact same `BROADCAST_MESSAGE`/`BROADCAST_LINK` is safe - each
bot's queue dedupes by a hash of the message+link, so nothing gets posted twice. Editing the
text is treated as a genuinely new broadcast.

If you run multiple bot configs against one shared Bluesky account (an advanced setup - e.g.
several different feeds all posting to the same account), the target list only includes the
first config per distinct account, not every config - posting the identical broadcast from two
configs sharing one account would otherwise have the second attempt correctly rejected by
Bluesky as a duplicate, surfacing as a misleading "uncertain" failure. This has no effect if
every bot config already has its own distinct account, which is the common case.

If a target bot's fleet process doesn't drain the broadcast within its configured
`maxItemAgeMinutes` (see the `freshness` section of `fleet.json` - 120 minutes in the example
config), the item is silently marked skipped and never posts on that bot. A re-run reports it as
"already present," which only means a row with this exact message+link still exists - not that
it posted. To force a genuine resend, change the message text (even trivially) so it hashes to a
new dedupeKey.

An Open Graph card for `LINK` is scraped once (not once per account) and attached if the page
has a usable title; if the scrape fails or the link has no title, the message still posts as
plain text with the link auto-detected into a clickable link, same as any other post.

## Legacy import

`fleet/importLegacyFleet.ts` migrates an existing per-bot legacy deployment
(one `docker-compose.yml` per bot directory, à la the original single-bot
mode) into a fleet config tree plus one `BotStore` per bot. Run it with tsx,
directly - there's no `package.json` script for it:

```bash
NODE_NO_WARNINGS=1 npx tsx fleet/importLegacyFleet.ts
```

It reads env vars (all optional, with defaults matching a `/home/skyfleet`
→ `/home/skyfleet-next` layout):

- `LEGACY_SOURCE_ROOT` - root directory holding one subdirectory per legacy
  bot, each with its own `docker-compose.yml`. Default `/home/skyfleet`.
- `FLEET_TARGET_CONFIG_ROOT` - where to write `bots/<botId>/{bot.json,config.json}`.
  Default `/home/skyfleet-next/config`.
- `FLEET_TARGET_DATA_ROOT` - where to write each bot's `state.sqlite`
  (`<root>/bots/<botId>/state.sqlite`). Default `/home/skyfleet-next/data/fleet`.
- `FLEET_TARGET_SECRETS_PATH` - the secrets JSON file to write/merge app
  passwords into. Default `/home/skyfleet-next/secrets/bsky-fleet.json`.
- `LEGACY_ONLY_BOT` - optional comma-separated allowlist of bot ids; if set,
  only those subdirectories of `LEGACY_SOURCE_ROOT` are imported.

For each legacy bot directory (any subdirectory of `LEGACY_SOURCE_ROOT`
containing a `docker-compose.yml`), the importer:

1. Parses `IDENTIFIER` / `APP_PASSWORD` / `INSTANCE_URL` / `FETCH_URL` /
   `FETCH_INTERVAL` out of the compose file's `environment:` block, and
   resolves the bot's data directory from its `volumes:` mapping to
   `/build/data` (handling both a relative `./data` mount and an absolute
   path shared between bots).
2. Writes `bot.json` and `config.json` under the target config root (the
   legacy `config.json`'s `publishDate` field is dropped - it's dead in the
   legacy app itself, never read anywhere but assigned a default).
3. Writes the app password into the secrets file, keyed by bot id.
4. Recreates that bot's `state.sqlite` from scratch (removing any existing
   one first - the import is idempotent, not additive) and seeds it from the
   legacy `last.txt` (cursor), `db.txt` (seen values) and `persist.json`
   (session), if those files exist.

The importer never logs a secret value - only bot ids, identifiers, and
error messages reach the console. The secrets file is written with mode
`0600`.

Run this on the machine where the legacy fleet actually lives, with the
legacy containers stopped first (e.g. via whatever `down.sh`/`docker compose
down` the legacy deployment uses) - nothing should be writing to
`db.txt`/`last.txt`/`persist.json` while the importer reads them.

If `LEGACY_ONLY_BOT` is unset, the importer imports every legacy bot
directory it finds and exits non-zero only if it imported none of them (a
per-bot failure is logged and skipped, not fatal to the rest of the run).

## Rollback

`fleet/exportLegacyFleet.ts` is the reverse: it writes a fleet bot's current
state (`state.sqlite`) back out to the legacy `last.txt` / `db.txt` /
`persist.json` file shapes, so you can fall back to running the old
single-bot containers if the fleet daemon needs to be abandoned. Run it the
same way, directly with tsx:

```bash
NODE_NO_WARNINGS=1 npx tsx fleet/exportLegacyFleet.ts
```

Env vars:

- `LEGACY_SOURCE_ROOT` - where the legacy bot directories (each with a
  `docker-compose.yml`) live, same meaning as for the importer. Default
  `/home/skyfleet`.
- `FLEET_TARGET_DATA_ROOT` - where the fleet's `bots/<botId>/state.sqlite`
  files live. Default `/home/skyfleet-next/data/fleet`.
- `FLEET_LOCK_PATH` - path to the fleet daemon's PID lock file. Default
  `/home/skyfleet-next/data/fleet/fleet.pid`.
- `LEGACY_ONLY_BOT` - optional comma-separated allowlist of bot ids; if
  unset, every subdirectory of `<FLEET_TARGET_DATA_ROOT>/bots` is exported.

**The PID-lock invariant:** before doing anything else, the exporter checks
whether `FLEET_LOCK_PATH` is held by a live process
(`fleet/pidLock.ts`'s `isLockedByLiveProcess`, which reads the PID from the
lock file and signals it with `process.kill(pid, 0)` to check liveness). If
the fleet daemon is still running, the exporter refuses to run and exits
non-zero with:

```
Refusing to run: fleet daemon lock at <path> is held by a live process. Stop
the fleet daemon first (never run both publishers simultaneously).
```

This matters because the fleet daemon (`runFleet.ts`) holds the same lock
file for its own lifetime (acquired at startup, released on `SIGTERM`/
`SIGINT` or process exit) - if both the daemon and the exporter ran at once,
you'd have two processes racing to publish from the same bot accounts and
mutating the same on-disk state. **Always stop the fleet daemon (`docker
compose down`, or however it's deployed) before running the exporter.**

For each bot id, the exporter writes `persist.json` (if a session exists in
that bot's store), `last.txt` (if a cursor has been recorded), and `db.txt`
(if there are any seen values) into that bot's legacy data directory
(resolved the same way as the importer, from the legacy `docker-compose.yml`'s
volume mapping). It refuses to export a bot that has no `state.sqlite` at
all, rather than fabricating an empty legacy store.

## Cutover

To move a legacy deployment to fleet mode:

1. **Stop the legacy deployment** - bring down every legacy bot's
   `docker-compose.yml` (or however they're currently run) so nothing is
   writing to `last.txt`/`db.txt`/`persist.json`.
2. **Run the importer one final time** against the now-quiescent legacy
   data, so the fleet's state is seeded from whatever the legacy bots last
   recorded:
   ```bash
   LEGACY_SOURCE_ROOT=/home/skyfleet \
   FLEET_TARGET_CONFIG_ROOT=/home/skyfleet-next/config \
   FLEET_TARGET_DATA_ROOT=/home/skyfleet-next/data/fleet \
   FLEET_TARGET_SECRETS_PATH=/home/skyfleet-next/secrets/bsky-fleet.json \
   NODE_NO_WARNINGS=1 npx tsx fleet/importLegacyFleet.ts
   ```
3. **Get the image** (shared with the legacy single-bot mode - only the
   compose `command:` differs). CI publishes multi-arch images to GHCR on
   every tagged release, so pulling is the default - no local build or
   source checkout needed on the deploy host:
   ```bash
   docker pull ghcr.io/rmdes/bsky.rss:latest
   ```
   Pin to a specific version instead of `:latest` for reproducible deploys
   and easy rollback (`ghcr.io/rmdes/bsky.rss:2.3.0`). To build locally
   instead (e.g. testing an unreleased change), see documentation/DEPLOYMENT.md.
4. **Start the fleet daemon.** Copy `docker-compose.fleet.example.yml` to
   `/home/skyfleet-next/docker-compose.yml` (it already sets
   `FLEET_CONFIG_ROOT`, `FLEET_SECRETS_PATH`, `FLEET_DATA_ROOT`, and
   `FLEET_LOCK_PATH` to the container-internal `/build/...` paths, matching
   the `./config`, `./secrets`, `./data` volume mounts). Check `DRY_RUN` in
   that file before starting - it defaults to dry-run mode
   (`process.env.DRY_RUN !== "false"` in `fleet/runFleet.ts`), so the whole
   pipeline runs (feed poll, Open Graph scrape, image fetch/resize) except
   the final publish, which just logs what it would have posted. Set
   `DRY_RUN=false` once you've confirmed the dry run looks right, then:
   ```bash
   docker compose up -d
   ```
   Confirm it comes up cleanly (`docker compose logs -f` - look for
   `Fleet started: N active, 0 failed`) before decommissioning the legacy
   containers entirely.

If anything goes wrong after cutover, see **Rollback** above: stop the fleet
daemon first, then run the exporter to write the fleet's state back into the
legacy file shapes so the legacy containers can be brought back up.

## Upgrading a running deployment

`docker-compose.fleet.example.yml` (above) is the one-time bootstrap template
for a brand-new deployment - copy it once, pin a version, done. It does
**not** solve staying current: pinning an exact tag (recommended, for
reproducible rollback) means every later release needs that tag bumped by
hand before `docker compose pull` has anything new to fetch - `pull` only
re-resolves whatever tag the compose file already names.

`deploy/fleet/` and `deploy/canary/` track that compose file *in this repo*.
Cutting a release runs `yarn bump-version <X.Y.Z>` (`scripts/bump-version.sh`),
which updates `package.json`'s version and both compose files' image tags
together in one step - they can't drift apart, since nothing commits one
without the other. (It doesn't touch `CHANGELOG.md`; that entry is still
written by hand.) Point your deployment directory's git checkout at this,
and upgrading becomes:

```bash
cd /home/skyfleet-next   # wherever your deployment's git checkout lives
git pull
./deploy/fleet/deploy.sh
```

`deploy.sh` runs `docker compose -f deploy/fleet/docker-compose.yml
--project-directory . pull` then `... up -d --force-recreate` -
`--project-directory .` is what keeps the compose file's relative volume
paths (`./config`, `./secrets`, `./data`) resolving against your deployment
root rather than against this tracked file's own directory inside the git
checkout.

**One-time setup**, turning an existing deployment directory into a git
checkout without touching its existing `config`/`secrets`/`data`:

```bash
cd /home/skyfleet-next
git init
git remote add origin https://github.com/<your-fork>/bsky.rss.git
git sparse-checkout init --cone
git sparse-checkout set deploy/fleet
git fetch origin main --depth 1
git checkout main
mv docker-compose.yml docker-compose.yml.bak   # superseded by deploy/fleet/docker-compose.yml
cp deploy/fleet/.env.example deploy/fleet/.env  # then fill in NTFY_URL/NTFY_TOKEN if you use them
```

(Canary: same steps, `deploy/canary` in place of `deploy/fleet`.)

Secrets never ride along: `NTFY_URL`/`NTFY_TOKEN` live in `deploy/fleet/.env`
(gitignored, referenced via the compose file's `env_file:`), never in the
tracked `docker-compose.yml` - `config/`, `secrets/`, and `data/` stay
completely outside git's tracked paths, since `sparse-checkout set
deploy/fleet` only ever tracks that one subdirectory.

## Backing up the live deployment

`/home/skyfleet-next` (or wherever your fleet's config/secrets/data lives)
holds real app passwords and live AT-Proto session tokens - it is never
committed to git. If the host it runs on isn't one you control long-term,
back it up locally on demand:

```bash
rsync -avz --delete <ssh-host>:/home/skyfleet-next/ ~/fleet-backup/
```

Run this whenever you want a fresh snapshot. It is not automated by
default - turn it into a cron job yourself if you want it to run
unattended. This is deliberately not a git-based backup: the directory holds
live secrets and session tokens that should never enter any repository's
history, including a private one.

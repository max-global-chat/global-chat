# X Group — own server API (PHP + MySQL)

The app's own backend, on the user's Hostinger shared hosting
(PHP 8.3 + MySQL, no persistent processes). It is an **additional
transport** for the chat app — not a replacement for Nostr, MQTT
or Blossom. The app stays on GitHub Pages; the API lives at
`https://spry-lightseagreen-eel-67.hostingersite.com/api` and the
app reads that URL from `transports.json` (the `api` field), so
the address can change later without an app redeploy.

## What it is for

1. **A store that re-delivers.** The app posts the same signed
   kind-1 event it would publish to a relay; the server stores
   the envelope and any member can poll it later. A message sent
   while you were offline is there when you come back — even if
   every relay dropped it.
2. **Real enforcement, for server-routed messages.** The
   5,000-member cap, admin delete-for-everyone, disappearing
   messages and view-once are enforced here by the server
   instead of trusted to every client.
3. **Accounts that work across devices.** An opt-in server
   account (username + password) links a device identity to a
   username, so the same person can sign in on another device.
   Joining, reading and publishing stay login-free.
4. **Closed-app push from our server.** The server holds its own
   VAPID keypair and sends pushes for new messages (via a cron
   job), instead of each sender fanning out pushes peer-to-peer.

## What it is NOT

- Not realtime. Shared hosting cannot run a persistent
  WebSocket relay. The server leg is HTTPS polling (30–60 s),
  a reliability and accounts layer — not a realtime replacement
  for wss at 5,000-member scale.
- Not a replacement for the free stack. If the API is down or
  unreachable, the app works exactly as today (Nostr/MQTT/
  Blossom) and the server leg fails silent.
- Not a decryptor. The server never sees keys and never
  decrypts: a v2 envelope stays ciphertext here exactly as on a
  relay. Plaintext (v1) messages are stored as the relays store
  them — visible to the server, like any relay.
- Not total enforcement. The cap, admin delete, disappearing
  messages and view-once are enforced ONLY for messages that go
  through the server. The Nostr/MQTT paths remain honest-users:
  a modified client can still publish there. The server's admin
  list is its own (seeded by the room's first publisher) and is
  separate from the app's in-meta admin list — the two can drift.

## Deploy (hosting panel only — no shell)

1. **Create the site** (already done):
   `https://spry-lightseagreen-eel-67.hostingersite.com`,
   SSL on, files in `public_html`.
2. **Create the database** — hPanel > Databases > MySQL:
   create a database and a user for it (e.g. `xgroup`), note
   the host (usually `localhost`), name, user and password.
3. **Import the schema** — phpMyAdmin > select the database >
   Import > `tools/server-api/schema.sql`.
4. **Upload the files** — File Manager > `public_html/api/`:
   `api.php`, `lib.php`, `webpush.php`, `.htaccess`.
5. **Create the config** — in `public_html/api/`, copy
   `config.php.example` to `config.php` and fill in the database
   credentials and a long random `cron_secret`. `config.php`
   is NEVER committed to the repo and never uploaded from it.
6. **VAPID keys (for push)** — run `gen-vapid.php` once via a
   one-off Hostinger cron job
   (`php /home/<user>/domains/spry-lightseagreen-eel-67.hostingersite.com/public_html/api/gen-vapid.php`,
   output mailed to you), paste the printed public key and PEM
   private key into `config.php`, then DELETE `gen-vapid.php`
   from the server. Leave both empty to run without push.
7. **Cron job** — hPanel > Cron Jobs, every minute:
   `curl -s -X POST -H "X-Cron-Secret: <your cron_secret>" https://spry-lightseagreen-eel-67.hostingersite.com/api/cron/run`
   (or `wget -qO- --post-data='' --header="X-Cron-Secret: <secret>" <url>`).
   This deletes expired rows and sends queued pushes.
8. **Verify** — `curl https://spry-lightseagreen-eel-67.hostingersite.com/api/health`
   must answer `{"ok":true,"version":1,...}`. Then
   `curl https://spry-lightseagreen-eel-67.hostingersite.com/api/vapid`
   should show the public key once it is configured.
9. **Point the app at it** — `transports.json` already carries
   `"api": "https://spry-lightseagreen-eel-67.hostingersite.com/api"`.
   The app reads it at boot; a missing or invalid `api` value
   disables the server leg silently. The probe script
   (`tools/probe-transports/probe.mjs`) preserves the `api`
   field when it rewrites `transports.json`.

## The code counter (moves the 4-char codes off Cloudflare)

Every member's 4-character code comes from one atomic counter.
It used to be a free Cloudflare Worker + Durable Object; it now
lives here, so the app depends on nothing outside this server.

- **Endpoint:** `POST /api/codes` (body ignored, anonymous).
  Returns `{"ok":true,"seq":N}`; the app turns the seq into the
  code with the same permutation the worker used (seq 1 →
  "1NTP"). 409 `exhausted` when the 36^4 namespace is used up;
  10 requests/minute per IP. Rude codes are burned server-side
  (same blocklist as the worker and the app).
- **Atomicity:** one row in `counter_state`, one statement
  (`UPDATE ... SET seq = LAST_INSERT_ID(seq + 1)`) — two
  simultaneous callers can never receive the same seq.
- **Deploy (after the base API is up):**
  1. phpMyAdmin > select the database > Import >
     `tools/server-api/schema-codes.sql` (creates the table).
  2. Read the worker's current sequence — this BURNS one code,
     so do it once, right before seeding:
     `curl -s -X POST https://global-chat-codes.max-global-chat.workers.dev/next`
     → `{"seq": N}`.
  3. Seed the counter in phpMyAdmin's SQL tab (replace N with
     the number from step 2, + 1000):
     `INSERT IGNORE INTO counter_state (id, seq) VALUES (1, N);`
     The + 1000 is the safety margin: members on the old app
     still ask the worker until the new app is deployed, so the
     server must start above any seq the worker can hand out in
     that window (1,000 codes is 0.06% of the namespace). If the
     worker does not answer at step 2, use the highest seq among
     the members' known codes (the app's `codeToSeq` inverts any
     code) + 1000 instead.
  4. Deploy the app (the counter URL is gone from it; it uses
     the server API base). Verify live: two rapid
     `curl -s -X POST .../api/codes` must return two different
     seqs, and a fresh member must get a real (non-provisional)
     code.
- **After the switch** the worker is idle. Leave it running
  (it costs nothing and old app versions still ask it) — delete
  it only once no old build is in use. The worker source stays
  in `tools/counter-worker/` as the reference for the encoding.

## Endpoints

| Method | Path | What it does |
|---|---|---|
| GET | /api/health | Liveness: `{ok:true, version:1}` |
| GET | /api/vapid | The server's Web Push public key (or null) |
| POST | /api/codes | Allocate the next code sequence → `{ok, seq}`. 409 `exhausted`; anonymous, 10/min per IP |
| POST | /api/messages | Publish an envelope `{room, event, preview?, viewOnce?, deviceId?, token?}` → `{ok, id, storedAt}`. 403 `room_full` at 5,000 distinct senders |
| GET | /api/messages?room&since&limit&pub | Poll envelopes, oldest-first, ≤100. `since` is a server row id (`next` cursor); `since=0` returns the most recent 100 |
| DELETE | /api/messages | Admin-only delete-for-everyone `{token, room, messageId}` |
| POST | /api/rooms/admins | Admin add/remove `{token, room, username, action}` |
| POST | /api/auth/register | Optional account `{username, password, pubkey?, deviceId?}` → `{token, username}` |
| POST | /api/auth/login | Same shape; wrong password is 401 |
| GET | /api/auth/me | Who is this token (header or `?token=`) |
| POST | /api/push/subscribe | Store a Web Push subscription `{endpoint, keys, room, deviceId?, token?}` |
| POST | /api/cron/run | Cron only (secret): expire cleanup + send queued pushes |

## Limits (honest)

- Polling, not realtime: the server leg polls every 30 s (60 s
  idle). A message that only went to the server can take up to
  a minute to appear on a device whose wss is live.
- Shared-hosting process limits (120 max processes, 60 PHP
  workers on this plan): the API is a reliability/accounts
  layer. At 5,000-member scale it stores and re-delivers; it
  does not replace live wss delivery.
- The member cap counts distinct senders of server-routed
  messages in the last 30 days. A member who only ever used
  wss does not count until they publish through the server.
- The server's admin list is separate from the app's in-meta
  admin list. The first publisher of a room becomes its first
  server admin; admins manage the rest via /api/rooms/admins.
- A view-once row is delivered once — to the first poller other
  than its sender — then deleted. If the recipient never polls
  (e.g. they only use wss), the wss copy is governed by the
  app's own view-once rules instead.
- Push previews for encrypted messages are sender-supplied
  (the server cannot decrypt). When the sender sends none, the
  push reads "New message". Peer fan-out push (the existing
  group-VAPID path) stays as well; the service worker collapses
  both under one notification tag.
- Rate limits: 60 publishes/minute per IP, 120/minute per
  sender pubkey, 10 auth attempts/minute per IP, 10 code
  allocations/minute per IP.
- The API's CORS allows only `https://global-chat.is-a.dev`
  and `https://x-group.is-a.dev`.
- The counter seed is a deploy-time value, not code: the
  `counter_state` row is created by `schema-codes.sql` and
  seeded by hand (see "The code counter"). The endpoint never
  auto-creates the row at 0 — seq 1 ("1NTP") is already taken,
  and auto-seeding would hand out a duplicate. A missing row
  is a 500 `counter_unavailable`, never a wrong code.

## Files

- `api.php` — router + all endpoints.
- `lib.php` — config, PDO, CORS, rate limits, tokens, envelope
  validation, the code-counter encoding + atomic allocation.
  Prepared statements everywhere.
- `webpush.php` — VAPID (ES256 JWT) + RFC 8291 aes128gcm push
  encryption, openssl only. No Composer.
- `schema.sql` — MySQL schema (import in phpMyAdmin).
- `schema-codes.sql` — the counter table (import in phpMyAdmin
  after `schema.sql`; the seed is a separate SQL-tab step).
- `config.php.example` — copy to `config.php` on the server.
- `gen-vapid.php` — one-off keypair generator; delete after use.
- `.htaccess` — routes /api/* to api.php; blocks the internals.

## Testing notes

- The app side is harness-tested (`harness/test-server-api.mjs`):
  publish/poll/dedup, fail-silent, the transports.json `api`
  field, the register/login token flow, and no regression in the
  earlier suites. The counter is harness-tested too
  (`harness/test-counter.mjs`): the PHP encoding is run against
  the app's encoding for the same seqs (including every rude
  code's seq), the app upgrades a provisional code from
  `POST /codes`, and no Cloudflare worker URL remains anywhere
  in the app.
- The PHP is syntax-checked with `php -l` on the build machine
  (php-cli is installed there). After upload, verify with
  `GET /api/health` first; a 500 there means `config.php` or the
  database is wrong — check the Hostinger error log. The first
  live push (a real subscription, a real message, the cron run)
  is the real test of the push path. The counter has no live
  MySQL test on the build machine — verify it live with two
  rapid `POST /api/codes` (two different seqs) right after
  seeding.

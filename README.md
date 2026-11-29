# Global Chat — one worldwide room, no login

A WhatsApp-like global chat group as a **single static file** (`index.html`).
Open the link and start chatting immediately — no account, no password,
no email, no member limit, no Join Now screen. A unique display name is
assigned automatically on first open and can be changed anytime.
Mobile-first layout with a dark mode ("night vision") toggle in the header.

## How it works

| Piece | How it is done |
|---|---|
| **Mobile-first** | `viewport-fit=cover`, dynamic viewport height (`100dvh`), safe-area insets for notch/home indicator, sticky composer above the keyboard, header/input that never overflow on a 360 px phone, bubbles/media that scale to screen width, ≥44 px touch targets, 16 px inputs (stops iOS zooming in), no horizontal scrolling. Works on desktop too (max-width 900 px, centred). |
| **Dark mode ("night vision")** | Moon/sun toggle in the header. Whole app is themed with CSS variables (background, bubbles, header, input, modals, text). Default follows the device's `prefers-color-scheme`; the toggle overrides it and the choice persists in `localStorage`. |
| **No Join Now barrier** | There is no welcome dialog any more. Opening the link drops the user straight into the chat with the input focused and ready to type. |
| **Unique display names** | On first open each user is automatically assigned a friendly unique name like `HappyFox-4821` (adjective + animal + 4 digits), stored in `localStorage` so it survives reloads. Change it anytime from the 👤 button in the header or from the group menu — if the name is already taken by a member seen online/in messages, a number is appended (e.g. `HappyFox-4821-2`) and the user is told the name they ended up with. Chatting is never blocked while choosing a name. Honest limit: uniqueness is checked against members actually seen (presence peers on MQTT, or on the Nostr fallback when MQTT is down, plus senders in history) — the random 4-digit suffix is what keeps collisions rare. |
| **Live messaging** | Two transports, same room (`max-global-chat-v1`), same message JSON, no account/key/login for either. (1) Public MQTT-over-WebSockets brokers, tried in order: `wss://broker.emqx.io:8084/mqtt`, then `wss://broker.hivemq.com:8884/mqtt`, then `wss://test.mosquitto.org:8081/mqtt`, with failover on timeout/error/close. MQTT 3.1.1 (protocolVersion 4) with a 20 s connect timeout — measured cold connects take ~7 s (EMQX), ~11 s (Mosquitto) and ~21 s (HiveMQ) through a proxy, so the old 7 s timeout abandoned each broker just before it would have connected. (2) Nostr relays on standard port 443 (`wss://nos.lol`, `wss://relay.primal.net`) for small text messages, photos, file offers, group meta and WebRTC signalling — a second path for networks where the MQTT ports never answer. A per-device signing key is generated once and kept only in that browser's `localStorage`; it is not a login. The header/footer show which connection is in use and a plain-language reason when one fails. Messages typed while offline show ⏳ and are queued, then sent automatically once a connection returns. |
| **Message history — nothing disappears** | Nostr relays store events, so a new joiner loads the last ~100 messages (and the last 5 group-meta events) on connect, and history also stays in that browser's `localStorage` after the first load — **text only, last 100 messages; inline photos/videos are never written to `localStorage`** (a data URL can be ~100 KB, and a few dozen of those would blow the ~5 MB quota and lose the whole history). A message saved without its media is a stub: when the full event arrives from live/relay history it replaces the stub in place. Photos are compressed step by step (1280 → 960 → 640 → 480 → 320 px) until they fit the relay event limit (~100 KB), so they travel live **and** stay in history even when MQTT is down. A video that cannot fit is uploaded once and sent as a **hosted video** (see the Videos row) — the message carrying its URL and thumbnail is itself a persistent Nostr event, so it never vanishes on reload or for a late joiner. Other media that cannot fit is sent as a **file offer** (thumbnail + Download button) in the same persistent Nostr event; only the bytes are fetched on demand, direct from the sender. **Scale:** the in-memory store is capped at the last 200 messages, and the page only ever keeps the latest ~50 message bubbles in the DOM — older messages are one tap away on "↑ Load older messages" (and "↓ Jump to latest" returns). Incoming messages are batched and rendered at most every 250 ms, so a burst of a thousand arrivals costs one re-render, not a thousand; during a burst a calm banner says "Many messages arriving — showing the latest" instead of the page freezing. |
| **Sending** | Messages are rate-limited on the client: at most ~1 published message per second (a short FIFO queue), text is capped at 4,000 characters, and the offline outbox is capped at 50. The local echo still appears instantly; only the publish is paced, so one client cannot flood the room or the relays. |
| **Connection resilience** | Reconnects use exponential backoff with jitter — MQTT failover waits grow per full broker cycle (1.5 s → 3 s → 6 s → 12 s → 24 s, capped at 30 s, plus up to 1 s jitter) and Nostr retries start at 5 s and double to 60 s — so a mass reconnect after an outage does not hammer the next broker/relay all at once. |
| **No login** | No account, no password, no email. A unique display name is assigned automatically (see above) and stored only on the device. Editable anytime from the header. |
| **Group name & logo** | Published as a **retained** MQTT message AND as a Nostr event, so every new joiner instantly sees the current name and logo and every open browser updates live with no reload. A timestamp guards against an older copy overwriting a newer change, and the last known name/logo is also saved in `localStorage` so a reload shows it instantly. Anyone can change them from the header — and that is the **only** thing anyone can change. There is no settings panel, admin panel, or config UI. The logo is compressed to a small square and stored as a tiny data URL. |
| **Share preview** | `index.html` has Open Graph + Twitter meta tags (`og:title`, `og:description`, `og:image`, `twitter:card`) pointing at `og-image.png` (1200×630, in the repo root — deploy it alongside `index.html`). Honest limit: WhatsApp/Telegram crawlers read only the static meta tags — they do not run the page's live sync — so an external shared-link preview always shows the last published default image/name. There is no Join Now screen in the app: the link opens straight into the live chat. |
| **Presence / member count** | Each browser publishes a presence heartbeat; the header counts unique IDs seen in the last 60 s. You always count as 1 yourself, even before the first heartbeat succeeds, and stale peers expire after 60 s without a heartbeat. Presence goes over MQTT when it is up, and falls back to the Nostr path when MQTT is down, so the count works on the Nostr-only connection the live tests actually use — heartbeats older than 120 s are ignored, so relay history cannot inflate it. **Scale:** the peer map is capped at 500 entries (stalest evicted first) and the count shows "500+ online" at the cap instead of pretending to be exact. Heartbeats back off as the room grows — 20 s in a small room, up to 60 s in a huge one — plus up to 5 s of random jitter, so a million clients never heartbeat in lockstep. |
| **Typing indicator** | Typing events are published (throttled to one per 2 s per client) and shown under the messages, at most 3 names. The typers map is capped at 50 entries. |
| **Small files** | Photos are compressed progressively (see history row) and sent inline as data URLs when they fit a Nostr event (~100 KB). Other files ≤ 200 KB are sent inline if they fit too; otherwise they become a file offer with a preview where possible. Images and thumbnails are lazy-loaded (`loading="lazy"`, async decode) and videos use `preload="metadata"`, so opening the room does not decode megabytes of media at once. Last ~200 messages are kept in memory, last 100 (text only) in `localStorage`. |
| **Videos — WhatsApp-style** | Upload first, message second — the way WhatsApp does it. When you pick a video that is too big to send inline (over the ~100 KB relay limit), **your bubble appears immediately, but only you can see it**: first-frame thumbnail, a clock icon inside a circular progress ring that fills as it uploads, and "Uploading…" — with a Cancel button. **Nobody else sees anything until the upload completes.** Only then is the message sent, carrying the hosted video URL plus the inline thumbnail. Everyone then sees a bubble with the thumbnail, a **large central white ▶ play button**, duration and file size, and a **Download button in the same bubble**. Tapping ▶ swaps the thumbnail for a player that **streams the hosted video, so it starts playing while it keeps downloading in the background** (the browser equivalent of WhatsApp's play-while-downloading; WhatsApp itself uses an encrypted chunk sidecar — this app does not claim to do that). Videos on screen also start buffering in the background while you look at them (viewport-gated, at most 2 at a time, and a bubble that scrolls away stops fetching), so the first tap usually starts near-instantly instead of buffering for tens of seconds. Tapping **Download** fetches the hosted file with a live percentage and MB count (e.g. “Downloading 42% · 12.4 MB of 34.5 MB”) and saves it under its original name, so you can both watch and save from the same bubble — the percentage uses the size the message already knows, so it works even when the host never declares the file size, and it keeps updating on the button you actually see even if new messages arrive and the list re-renders mid-download. **One upload serves the whole group, and the video stays watchable after the sender goes offline** — the sender only needs to be online while it uploads. Uploads go to **Primal's Blossom server** (no account, no API key; the upload is a PUT of the file bytes with a Nostr-signed auth event, using the same per-device key the app already uses — verified end-to-end from a test client: an 82 KB clip and the 33 MB test video both uploaded, and the returned link serves the video directly with Range support). If the upload fails, the bubble says so plainly with **Retry** and a **"Send as direct transfer"** fallback — never a silent drop. Videos over **2 GB** are not attempted at all — the bubble says so and offers the direct-transfer fallback instead. Tiny videos that fit the relay limit still go inline and play immediately, also with a Download button. A playback error or a stall never marks a video gone: the bubble shows **"Couldn't load this video — tap to try again"** with a Retry button and the Download button stays — only a confirmed 404/410 marks it "no longer available". The stall check is progress-aware: it only gives up after 45 s with no data arriving at all (120 s absolute), so a slow-but-moving fetch is never called "stuck". **Honest limits:** Primal publishes no size limit or expiry for its Blossom files, so a hosted video is kept with **no stated size limit or expiry** — but Blossom is a free third-party service, not our server, so availability is **not guaranteed forever**. The 33 MB video is the largest size verified live; larger files are attempted but not verified. Blossom has no resumable upload, so a retry starts from scratch, and videos are uploaded as picked (no compression step, unlike WhatsApp). Hosted videos are public URLs — anyone with the link can watch — but the room itself is public anyway, and nothing here is end-to-end encrypted. For a permanent link, paste a Google Drive / Dropbox link in the chat instead. |
| **Large files (1 GB – 1000 GB+)** | **Never uploaded anywhere** (videos are the exception — see the Videos row). The sender posts a *file offer* (name, size, type, plus a small thumbnail for photos/videos) — the offer itself is a persistent Nostr event, so it appears immediately for everyone and stays in history. A receiver taps **Download** (or the thumbnail): **files up to ~2 MB are fetched in ~60 KB chunks over Nostr** (each chunk its own small relay event, reassembled in order — this works even when WebRTC cannot connect at all, e.g. both devices behind proxies/NATs with STUN-only servers); **larger files stream directly device-to-device** over a WebRTC data channel in 16 KB chunks, with signalling over MQTT **or** Nostr (offer/answer/ICE, de-duplicated by ID, and ICE candidates that arrive before the remote description is set are held and added afterwards instead of being dropped). **Scale:** at most 3 downloads run at once per client (extras wait in a "Queued…" queue) and at most 3 chunked sends, so one popular file cannot make a client publish hundreds of chunk events simultaneously. If a download gets no answer / no data within ~30 s, the bubble now says so plainly ("Couldn't reach the sender — check they are still online, then tap Download again") instead of silently reverting the button. Progress is shown live. Once a video (or audio) download finishes, it plays **inline in the same chat bubble** (tap ▶) and the **Download** button stays in that same bubble to save it to the device; the sender can also play their own video offer straight away from the local file. The sender must stay online during the transfer, and after a reload a file must be fetched again — nothing is stored permanently. For a permanent link, paste a Google Drive / Dropbox link in the chat instead. |
| **Voice notes** | Recorded with `MediaRecorder`, sent inline if small, otherwise as a direct-transfer offer. |
| **Sharing** | The **Invite** button copies the page URL and gives ready-to-paste share text. No member limit. |

## Scale — what this build does, and the hard limit

**What this build does to stay alive under load (all client-side, in `index.html`):**

- **Windowed message list** — at most ~50 message bubbles are ever in the DOM (the latest ones); older messages are paged in with "↑ Load older messages" / "↓ Jump to latest". The in-memory store is capped at the last 200 messages.
- **Flood control** — incoming messages are batched and rendered at most every ~250 ms, de-duplicated by id in O(1), and during a burst the page shows "Many messages arriving — showing the latest" instead of freezing.
- **Presence at scale** — the peer map is capped at 500 entries, only an aggregated count is shown ("500+ online" at the cap), and heartbeats back off from 20 s toward 60 s as the room grows, with random jitter so clients never heartbeat in lockstep. Typing is throttled and capped.
- **Lazy media** — images/thumbnails load lazily and decode asynchronously; file contents are never auto-fetched; at most 3 downloads and 3 chunked sends run at once per client.
- **Send rate limit** — at most ~1 published message per second per client, text capped at 4,000 characters, offline outbox capped at 50.
- **Reconnect backoff** — MQTT failover and Nostr retries use exponential backoff with jitter, so a mass reconnect does not hammer the next broker/relay all at once.

**The hard limit — read this plainly:** this client-side hardening keeps *your browser* from lagging or crashing when the room gets busy. It does **not** make the free public infrastructure underneath it capable of a million simultaneous users in one room all seeing every message in real time — nothing free can. The public MQTT test brokers (EMQX, HiveMQ, Mosquitto) and the public Nostr relays (nos.lol, relay.primal.net) are shared, rate-limited services run by others; under a flood they will throttle, drop, or disconnect clients, and a relay only keeps the last ~100 events per query, so a million people sending at once would still mean each person sees only a slice of the room. Even WhatsApp caps groups at ~1,024 members, and Telegram's mega-groups run on dedicated servers for exactly this reason.

**What a true million-user deployment would need:** a dedicated, clustered message broker / relay cluster (not public test brokers), a server that shards the room, fans messages out, and serves paginated history — plus moderation and abuse controls. This static file is written so that switch is a small one: the broker URLs (`BROKERS`), relay URLs (`NOSTR_RELAYS`), and room tag (`TOPIC_BASE`) are the single constants at the top of `index.html` — point them at your own clustered infrastructure when it exists and the client-side scale behaviour above still applies. No paid service or price is claimed or implied here.

## Safety / storage

- GitHub (or any static host) holds **only the code file and `og-image.png`**.
  No user files, photos, or videos are ever stored on GitHub.
- The MQTT brokers and Nostr relays carry only small text messages, name/logo
  data, presence heartbeats, and WebRTC signalling — no file storage. Three
  public MQTT test brokers are tried in order (EMQX, HiveMQ, Mosquitto) and
  two public Nostr relays on port 443 (nos.lol, relay.primal.net) provide a
  second live path and message history.
- **Videos** are uploaded once, straight from the sender's browser, to
  **Primal's Blossom server** (no account, no API key — see the Videos
  row). Primal publishes no size limit or expiry for its Blossom files,
  so a hosted video is kept with no stated size limit or expiry — but
  Blossom is a free third-party service, not our server, so availability
  is not guaranteed forever. Hosted videos are public URLs;
  nothing here is end-to-end encrypted, and the room itself is public.
- Large non-video transfers are peer-to-peer between the two devices
  involved, so they cannot strain a GitHub account, its storage, or its
  limits.

## Anti-tampering

All configuration (broker URL, topic namespace, limits) is fixed constants in
`index.html`. The UI exposes **no** way to edit code, topics, the broker, or
any other setting — only the group name and logo, as intended.

## Run it

Just open `index.html` in a browser (or host it on any static host, e.g.
GitHub Pages). No build step, no API keys, no backend.

> Note: the public test brokers/relays are shared, best-effort services.
> Messages are public to anyone who knows the topic/room, so don't share
> secrets in the group. Nostr relays reject events over ~100 KB (measured:
> 100 KB accepted, 200 KB rejected), so a video that cannot fit is
> uploaded once to Primal's Blossom server and sent as a hosted video
> (URL + thumbnail in the message — watchable after the sender leaves,
> kept with no stated size limit or expiry), while
> other media that cannot fit is sent as a file offer with a thumbnail
> instead of inline — the offer stays in history, and files up to ~2 MB
> are then fetched in ~60 KB chunks over Nostr when the receiver taps
> Download (larger files use WebRTC direct transfer). WebRTC data channels
> need ICE connectivity between the two devices: with STUN-only servers
> and both peers behind strict proxies / NATs the channel may never open
> — the chunked path exists for exactly that case, and the hosted-video
> path exists for videos, which is why a large video no longer depends
> on the sender staying online. If every live connection is unreachable
> from a network, the app keeps cycling through them and shows which one
> it is trying — a message typed meanwhile shows ⏳ and is sent when a
> connection succeeds. Typing still needs MQTT; when only Nostr is up, the
> online count now works via a Nostr presence fallback (tiny
> heartbeat, same backoff, stale ones ignored), while typing
> indicators stay unavailable until MQTT connects.
> For a private production room, point the broker/relay constants at your
> own servers — that is a code change, not something users can do from
> the app.

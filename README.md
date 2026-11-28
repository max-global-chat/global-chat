# Global Chat — one worldwide room, no login

A WhatsApp-like global chat group as a **single static file** (`index.html`).
Open the link, pick a display name, and start chatting — no account, no
password, no email, no member limit.

## How it works

| Piece | How it is done |
|---|---|
| **Live messaging** | Two transports, same room (`max-global-chat-v1`), same message JSON, no account/key/login for either. (1) Public MQTT-over-WebSockets brokers, tried in order: `wss://broker.emqx.io:8084/mqtt`, then `wss://broker.hivemq.com:8884/mqtt`, then `wss://test.mosquitto.org:8081/mqtt`, with failover on timeout/error/close. MQTT 3.1.1 (protocolVersion 4) with a 20 s connect timeout — measured cold connects take ~7 s (EMQX), ~11 s (Mosquitto) and ~21 s (HiveMQ) through a proxy, so the old 7 s timeout abandoned each broker just before it would have connected. (2) Nostr relays on standard port 443 (`wss://nos.lol`, `wss://relay.primal.net`) for small text messages, file offers, group meta and WebRTC signalling — a second path for networks where the MQTT ports never answer. A per-device signing key is generated once and kept only in that browser's `localStorage`; it is not a login. The header/footer show which connection is in use and a plain-language reason when one fails. Messages typed while offline show ⏳ and are queued, then sent automatically once a connection returns. |
| **Message history** | Nostr relays store events, so a new joiner loads the last ~100 messages (and the last 5 group-meta events) on connect — photos included if they fit the relay event limit (~100 KB; a photo over that is shrunk to 640 px so it still persists, and only an extremely detailed photo stays live-only via MQTT). History also stays in that browser's `localStorage` after the first load. Large files are never stored anywhere — they stay as direct device-to-device offers. |
| **No login** | First open asks only for a display name, stored in `localStorage`. Editable anytime from the group header menu. |
| **Group name & logo** | Published as a **retained** MQTT message AND as a Nostr event, so every new joiner instantly sees the current name and logo and every open browser updates live with no reload. A timestamp guards against an older copy overwriting a newer change, and the last known name/logo is also saved in `localStorage` so a reload shows it instantly. Anyone can change them from the header — and that is the **only** thing anyone can change. There is no settings panel, admin panel, or config UI. The logo is compressed to a small square and stored as a tiny data URL. |
| **Share preview / Join Now** | `index.html` has Open Graph + Twitter meta tags (`og:title`, `og:description`, `og:image`, `twitter:card`) pointing at `og-image.png` (1200×630, in the repo root — deploy it alongside `index.html`). The welcome dialog is the live join preview: it shows the current group logo and name, updating in real time if they change while the dialog is open, with a prominent **"Join Now — Start chatting"** button. Honest limit: WhatsApp/Telegram crawlers read only the static meta tags — they do not run the page's live sync — so an external shared-link preview always shows the last published default image/name, while the in-app preview is always live and current. |
| **Presence / member count** | Each browser publishes a presence heartbeat every 20 s; the header counts unique IDs seen in the last 60 s. You always count as 1 yourself, even before the first heartbeat succeeds, and stale peers expire after 60 s without a heartbeat. |
| **Typing indicator** | Typing events are published (throttled) and shown under the messages. |
| **Small files** | Photos are compressed (max 1280 px, JPEG) and sent inline as data URLs if ≤ 800 KB. Other files ≤ 200 KB are sent inline too. Last ~200 messages are kept in memory + `localStorage`. |
| **Large files (1 GB – 1000 GB+)** | **Never uploaded anywhere.** The sender posts a *file offer* (name, size, type). A receiver taps **Download**, and the file streams **directly device-to-device** over a WebRTC data channel in 16 KB chunks, with MQTT used only for signalling (offer/answer/ICE). Progress is shown live. The sender must stay online during the transfer. For a permanent link, paste a Google Drive / Dropbox link in the chat instead. |
| **Voice notes** | Recorded with `MediaRecorder`, sent inline if small, otherwise as a direct-transfer offer. |
| **Sharing** | The **Invite** button copies the page URL and gives ready-to-paste share text. No member limit. |

## Safety / storage

- GitHub (or any static host) holds **only the code file and `og-image.png`**.
  No user files, photos, or videos are ever stored on GitHub or on any server.
- The MQTT brokers and Nostr relays carry only small text messages, name/logo
  data, presence heartbeats, and WebRTC signalling — no file storage. Three
  public MQTT test brokers are tried in order (EMQX, HiveMQ, Mosquitto) and
  two public Nostr relays on port 443 (nos.lol, relay.primal.net) provide a
  second live path and message history.
- Large transfers are peer-to-peer between the two devices involved, so they
  cannot strain a GitHub account, its storage, or its limits.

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
> 100 KB accepted, 200 KB rejected), so very large inline media goes live
> via MQTT only and may not be in a late joiner's history. If every live
> connection is unreachable from a network, the app keeps cycling through
> them and shows which one it is trying — a message typed meanwhile shows
> ⏳ and is sent when a connection succeeds.
> For a private production room, point the broker/relay constants at your
> own servers — that is a code change, not something users can do from
> the app.

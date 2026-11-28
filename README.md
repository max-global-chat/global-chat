# Global Chat — one worldwide room, no login

A WhatsApp-like global chat group as a **single static file** (`index.html`).
Open the link, pick a display name, and start chatting — no account, no
password, no email, no member limit.

## How it works

| Piece | How it is done |
|---|---|
| **Live messaging** | Public MQTT-over-WebSockets brokers (topic namespace `max-global-chat-v1`). Text and small media are published as JSON and arrive live in every open browser. **Multi-broker failover:** the app tries `wss://broker.emqx.io:8084/mqtt`, then `wss://broker.hivemq.com:8884/mqtt`, then `wss://test.mosquitto.org:8081/mqtt` in order, moving to the next on timeout / error / close (about 7–8 s per attempt), and cycling back to the first after trying all three. No API key, account, or login. The header/footer show which broker is being tried and a plain-language reason when one fails (e.g. "Couldn't reach EMQX — trying HiveMQ…"), instead of only "Reconnecting…". Messages typed while offline show ⏳ and are queued, then sent automatically once a broker connects. |
| **No login** | First open asks only for a display name, stored in `localStorage`. Editable anytime from the group header menu. |
| **Group name & logo** | Published as a **retained** MQTT message, so every new joiner instantly sees the current name and logo. Anyone can change them from the header — and that is the **only** thing anyone can change. There is no settings panel, admin panel, or config UI. The logo is compressed to a small square and stored as a tiny data URL. |
| **Presence / member count** | Each browser publishes a presence heartbeat every 20 s; the header counts unique IDs seen in the last 60 s. You always count as 1 yourself, even before the first heartbeat succeeds, and stale peers expire after 60 s without a heartbeat. |
| **Typing indicator** | Typing events are published (throttled) and shown under the messages. |
| **Small files** | Photos are compressed (max 1280 px, JPEG) and sent inline as data URLs if ≤ 800 KB. Other files ≤ 200 KB are sent inline too. Last ~200 messages are kept in memory + `localStorage`. |
| **Large files (1 GB – 1000 GB+)** | **Never uploaded anywhere.** The sender posts a *file offer* (name, size, type). A receiver taps **Download**, and the file streams **directly device-to-device** over a WebRTC data channel in 16 KB chunks, with MQTT used only for signalling (offer/answer/ICE). Progress is shown live. The sender must stay online during the transfer. For a permanent link, paste a Google Drive / Dropbox link in the chat instead. |
| **Voice notes** | Recorded with `MediaRecorder`, sent inline if small, otherwise as a direct-transfer offer. |
| **Sharing** | The **Invite** button copies the page URL and gives ready-to-paste share text. No member limit. |

## Safety / storage

- GitHub (or any static host) holds **only this code file**. No user files,
  photos, or videos are ever stored on GitHub or on any server.
- The MQTT brokers carry only small text messages, name/logo data, presence
  heartbeats, and WebRTC signalling — no file storage. Three public test
  brokers are tried in order (EMQX, HiveMQ, Mosquitto) so one unreachable
  broker no longer leaves the app stuck on "Reconnecting…".
- Large transfers are peer-to-peer between the two devices involved, so they
  cannot strain a GitHub account, its storage, or its limits.

## Anti-tampering

All configuration (broker URL, topic namespace, limits) is fixed constants in
`index.html`. The UI exposes **no** way to edit code, topics, the broker, or
any other setting — only the group name and logo, as intended.

## Run it

Just open `index.html` in a browser (or host it on any static host, e.g.
GitHub Pages). No build step, no API keys, no backend.

> Note: the public test brokers are shared, best-effort services. Messages are
> public to anyone who knows the topic, so don't share secrets in the group.
> If all three brokers are unreachable from a network, the app keeps cycling
> through them and shows which one it is trying — a message typed meanwhile
> shows ⏳ and is sent when a connection succeeds.
> For a private production room, point the broker constants at your own
> MQTT broker — that is a code change, not something users can do from the app.

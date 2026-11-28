# Global Chat — one worldwide room, no login

A WhatsApp-like global chat group as a **single static file** (`index.html`).
Open the link, pick a display name, and start chatting — no account, no
password, no email, no member limit.

## How it works

| Piece | How it is done |
|---|---|
| **Live messaging** | Public MQTT-over-WebSockets broker (`wss://broker.emqx.io:8084/mqtt`, topic namespace `max-global-chat-v1`). Text and small media are published as JSON and arrive live in every open browser. Auto-reconnects; the header shows **Live / Reconnecting**. |
| **No login** | First open asks only for a display name, stored in `localStorage`. Editable anytime from the group header menu. |
| **Group name & logo** | Published as a **retained** MQTT message, so every new joiner instantly sees the current name and logo. Anyone can change them from the header — and that is the **only** thing anyone can change. There is no settings panel, admin panel, or config UI. The logo is compressed to a small square and stored as a tiny data URL. |
| **Presence / member count** | Each browser publishes a presence heartbeat every 20 s; the header counts unique IDs seen in the last 60 s. |
| **Typing indicator** | Typing events are published (throttled) and shown under the messages. |
| **Small files** | Photos are compressed (max 1280 px, JPEG) and sent inline as data URLs if ≤ 800 KB. Other files ≤ 200 KB are sent inline too. Last ~200 messages are kept in memory + `localStorage`. |
| **Large files (1 GB – 1000 GB+)** | **Never uploaded anywhere.** The sender posts a *file offer* (name, size, type). A receiver taps **Download**, and the file streams **directly device-to-device** over a WebRTC data channel in 16 KB chunks, with MQTT used only for signalling (offer/answer/ICE). Progress is shown live. The sender must stay online during the transfer. For a permanent link, paste a Google Drive / Dropbox link in the chat instead. |
| **Voice notes** | Recorded with `MediaRecorder`, sent inline if small, otherwise as a direct-transfer offer. |
| **Sharing** | The **Invite** button copies the page URL and gives ready-to-paste share text. No member limit. |

## Safety / storage

- GitHub (or any static host) holds **only this code file**. No user files,
  photos, or videos are ever stored on GitHub or on any server.
- The MQTT broker carries only small text messages, name/logo data, presence
  heartbeats, and WebRTC signalling — no file storage.
- Large transfers are peer-to-peer between the two devices involved, so they
  cannot strain a GitHub account, its storage, or its limits.

## Anti-tampering

All configuration (broker URL, topic namespace, limits) is fixed constants in
`index.html`. The UI exposes **no** way to edit code, topics, the broker, or
any other setting — only the group name and logo, as intended.

## Run it

Just open `index.html` in a browser (or host it on any static host, e.g.
GitHub Pages). No build step, no API keys, no backend.

> Note: the public test broker is a shared, best-effort service. Messages are
> public to anyone who knows the topic, so don't share secrets in the group.
> For a private production room, point the broker constants at your own
> MQTT broker — that is a code change, not something users can do from the app.

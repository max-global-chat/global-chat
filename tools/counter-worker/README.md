# global-chat-codes — atomic counter service

A tiny Cloudflare Worker + Durable Object that hands out unique sequence
numbers for the Global Chat app's 4-character user codes. One `POST /next`
call = one never-repeated number, so two people joining at the same moment
can't claim the same code. The client turns the number into a 4-char code
with a fixed permutation (see the comment at the top of `worker.js`); the
worker burns any number whose code is on the rude blocklist, so no rude
code is ever handed out.

No personal data is involved: the request body is ignored, and the only
thing stored is one integer (the counter). Free tier only — no KV, no R2,
no paid features.

## Deploy (one-time, ~5 minutes)

1. Create a free Cloudflare account at https://dash.cloudflare.com/sign-up
   — no payment method needed.
2. Install Wrangler (the Cloudflare CLI):
   `npm i -g wrangler` (or use `npx wrangler` without installing).
3. Log in: `wrangler login` — this opens a browser window to approve.
4. From the repo root, deploy:
   ```
   cd tools/counter-worker
   wrangler deploy
   ```
5. Wrangler prints a URL like `https://global-chat-codes.<your-name>.workers.dev`.
   Copy it and paste it as the app's `COUNTER_URL` constant in `index.html`.
   (Until that constant is set, the app keeps using provisional codes.)

## Verify

```sh
curl https://global-chat-codes.<your-name>.workers.dev/health
# {"ok":true}

curl -X POST https://global-chat-codes.<your-name>.workers.dev/next
# {"seq":1}   (the first call; later calls return 2, 3, 4, ...)
```

Each `POST /next` returns the next integer, strictly increasing. If the
4-char namespace is ever exhausted it answers `409 {"error":"exhausted"}`.

## Limits (honest)

- **Free tier:** Workers + Durable Objects free tier allows 100,000 requests
  per day. One request per user join, so that covers ~100k joins/day.
- **If the worker is down or the daily limit is hit**, the app falls back to
  provisional codes derived from the device key — joining is never blocked.
  Provisional codes can theoretically collide; they are upgraded to a
  counter-assigned code as soon as the service answers again.
- **Namespace:** 4-char base-36 codes give 1,679,616 unique codes. Past
  that, the worker returns 409 and the app must extend to 5 chars.

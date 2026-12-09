// global-chat-codes — atomic 4-char code counter for the Global Chat app.
//
// Free tier only: Cloudflare Workers + Durable Objects (100k requests/day).
// No personal data is read, stored, logged, or echoed anywhere. The request
// body is ignored entirely; the only state is one integer (the counter) in
// Durable Object storage.
//
// How codes work (MIRRORS THE CLIENT — keep both in sync):
//   The client turns a seq number into a 4-char code with this exact
//   permutation, so the first codes look random-ish (e.g. "1NTP") instead of
//   "0001", "0002", ...:
//     MOD = 1679616  (36^4, the whole 4-char base-36 namespace)
//     MULTIPLIER = 1138573, OFFSET = 618576
//     code = base36( (seq * MULTIPLIER + OFFSET) % MOD ), zero-padded to 4
//     alphabet "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
//   The permutation is a bijection over 0..1679615, so every seq maps to a
//   distinct 4-char code and every 4-char code is reachable exactly once.
//   If the code for a seq is in the RUDE blocklist below, that seq is
//   "burned" (skipped, never handed out) and the worker increments again
//   until it finds a clean code. Burning is done here, server-side, so the
//   client can trust every seq it receives maps to a clean code.
//   When seq would exceed 1679615 the 4-char namespace is exhausted and the
//   worker answers 409 {"error":"exhausted"}; extending to 5 chars is a
//   later change, not handled here.

const MOD = 1679616; // 36^4
const MULTIPLIER = 1138573;
const OFFSET = 618576;
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

// Codes that must never be handed out. Kept in sync with the client.
const RUDE = new Set([
  'ANAL', 'ANUS', 'ARSE', 'CLIT', 'COCK', 'CRAP', 'CUNT', 'DICK',
  'DYKE', 'FUCK', 'FUKK', 'GOOK', 'JIZZ', 'KIKE', 'PISS', 'PORN',
  'SHIT', 'SLUT', 'SPIC', 'TWAT', 'WANK', 'WHOR', 'SH1T', '5HIT',
  'F0CK', 'C0CK', 'D1CK', 'P1SS', 'TW4T', 'SLU7', 'CUN7', 'FUKC',
  // '0000' is not rude, but seq 1214832 maps to it and an all-zero
  // code looks like a missing/unset code — burn that seq too.
  // Kept in sync with the client's CODE_RUDE in index.html.
  '0000',
]);

function codeForSeq(seq) {
  let n = (seq * MULTIPLIER + OFFSET) % MOD;
  let s = '';
  do {
    s = ALPHABET[n % 36] + s;
    n = Math.floor(n / 36);
  } while (n > 0);
  return s.padStart(4, '0');
}

// ---------------------------------------------------------------------------
// CORS — the app lives at https://x-group.is-a.dev (moved from
// https://global-chat.is-a.dev on 9 Dec 2026; both are allowed during
// the transition); localhost (any port) is allowed for local testing.
// Nothing else gets CORS headers.
// ---------------------------------------------------------------------------
const ALLOWED_ORIGINS = ['https://x-group.is-a.dev', 'https://global-chat.is-a.dev'];

function corsHeaders(req) {
  const origin = req.headers.get('Origin') || '';
  const allowed =
    ALLOWED_ORIGINS.indexOf(origin) >= 0 || /^http:\/\/localhost:\d+$/.test(origin);
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
  if (allowed) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function json(body, status, req) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(req) },
  });
}

// ---------------------------------------------------------------------------
// Durable Object: one instance for the whole app, holding a single integer.
// A single get+put inside one DO request is atomic per DO instance — two
// simultaneous callers can never receive the same seq.
// ---------------------------------------------------------------------------
export class Counter {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(req) {
    const url = new URL(req.url);

    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(req) });
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      return json({ ok: true }, 200, req);
    }

    if (req.method === 'POST' && url.pathname === '/next') {
      // Body is ignored entirely — no client data is read or stored.
      let seq = (await this.storage.get('seq')) || 0;

      // Burn rude seqs until the code is clean.
      for (;;) {
        seq += 1;
        if (seq > MOD - 1) {
          // 4-char namespace exhausted (36^4 = 1679616 codes, seqs 1..1679615
          // plus the burned ones). Refuse rather than hand out a duplicate.
          return json({ error: 'exhausted' }, 409, req);
        }
        if (!RUDE.has(codeForSeq(seq))) break;
      }

      await this.storage.put('seq', seq);
      return json({ seq }, 200, req);
    }

    return json({ error: 'not_found' }, 404, req);
  }
}

// ---------------------------------------------------------------------------
// Worker entry point: every request is routed to the single DO instance
// named 'global-chat-codes', so all callers share one atomic counter.
// ---------------------------------------------------------------------------
export default {
  async fetch(req, env, ctx) {
    const id = env.COUNTER_DO.idFromName('global-chat-codes');
    const stub = env.COUNTER_DO.get(id);
    return stub.fetch(req);
  },
};

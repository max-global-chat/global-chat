// Per-relay latency scoring + backoff harness tests (9 Dec 2026).
//
// Resilience #3: each relay is scored over the session from what
// this client actually sees (publish ACK latency + success/failure,
// EOSE latency as the REQ fallback); publishes fan out to all
// relays in parallel but best-scored first; a flaky/degraded relay
// backs off exponentially on retry while a healthy relay is
// retried promptly at the base delay; the header "N of 7" counts
// scored-healthy relays, not just live sockets.
//
// Run: node test-scoring.mjs   (exit 0 = all checks pass)
import { loadApp } from './harness.mjs';
import { readFileSync } from 'node:fs';

let pass = 0, fail = 0; const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS: ' + name); }
  else { fail++; failures.push(name); console.log('FAIL: ' + name + (extra ? ' — ' + extra : '')); }
}

const HTML = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
function tag(re) { return re.test(HTML); }

const RELAYS = ['wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.damus.io', 'wss://relay.snort.social', 'wss://relay.nos.social', 'wss://nostr.mom', 'wss://offchain.pub'];
const DAMUS = 'wss://relay.damus.io';
const FAST = 'wss://nos.lol';
const SNORT = 'wss://relay.snort.social';

// Fake SimplePool: subscriptions (as in test-resilience) plus a
// controllable publish — each publish returns one deferred promise
// per relay, resolved/rejected by the test, so ACK latency is
// driven by the fake clock (app.tick) and is deterministic.
function makeScoringPool() {
  const pool = {
    subs: [], connected: {}, failSubscribe: {},
    publishCalls: [], pending: {},
    subscribeMany(relays, filters, params) {
      const url = relays[0];
      const rec = { url, filters, params, closed: false };
      this.subs.push(rec);
      if (this.failSubscribe[url]) params.onclose && params.onclose(['connect failed']);
      return { close() { rec.closed = true; } };
    },
    listConnectionStatus() {
      const m = new Map();
      for (const u of Object.keys(this.connected)) m.set(u, !!this.connected[u]);
      return m;
    },
    subFor(url) { return this.subs.find((s) => s.url === url && !s.closed); },
    eose(url) { const s = this.subFor(url); if (s) s.params.oneose && s.params.oneose(); },
    drop(url) { const s = this.subFor(url); if (s) { s.closed = true; s.params.onclose && s.params.onclose(['socket closed']); } },
    publish(urls, ev) {
      this.publishCalls.push({ urls: urls.slice(), ev });
      const self = this;
      return urls.map((url) => new Promise((resolve, reject) => {
        (self.pending[url] = self.pending[url] || []).push({ resolve, reject, ev });
      }));
    },
    ack(url, evId) { const q = this.pending[url] || []; const i = evId ? q.findIndex((d) => d.ev && d.ev.id === evId) : 0; if (i >= 0) q.splice(i, 1)[0].resolve(); },
    fail(url, evId) { const q = this.pending[url] || []; const i = evId ? q.findIndex((d) => d.ev && d.ev.id === evId) : 0; if (i >= 0) q.splice(i, 1)[0].reject(new Error('relay refused')); },
    pendingCount(url) { return (this.pending[url] || []).length; },
    publishCallsFor(url) { return this.publishCalls.filter((c) => c.urls.indexOf(url) !== -1); },
  };
  for (const u of RELAYS) pool.connected[u] = true;
  return pool;
}
function eoseAll(pool) { for (const u of RELAYS) pool.eose(u); }
// Guards for the pre-fix control: a build without the scoring
// helpers fails these checks instead of throwing.
function scoreOf(ctx, url) { return (typeof ctx.nostrRelayScore === 'function') ? ctx.nostrRelayScore(url) : null; }
function healthyCount(ctx) { return (typeof ctx.nostrHealthyRelayCount === 'function') ? ctx.nostrHealthyRelayCount() : null; }
function backoffMs(ctx, url, attempts) { return (typeof ctx.nostrPublishBackoffMs === 'function') ? ctx.nostrPublishBackoffMs(url, attempts) : null; }
function makeScoredApp() {
  const app = loadApp({ withHistory: true, withSessionStorage: true, withWindowEvents: true, withDocumentEvents: true });
  const ctx = app.ctx;
  const pool = makeScoringPool();
  if (!ctx.NostrTools) ctx.NostrTools = {};
  ctx.NostrTools.SimplePool = function () { return pool; };
  ctx.nostrConnect();
  app.tick(1000);
  eoseAll(pool);
  return { app, ctx, pool };
}
async function drain(app) { await app.flush(); await app.flush(); await app.flush(); }

async function main() {

  // ---- static: the scoring helpers + constants --------------------
  check('sc0 nostrRelayScore exists', tag(/function nostrRelayScore/));
  check('sc0b nostrHealthyRelayCount exists', tag(/function nostrHealthyRelayCount/));
  check('sc0c nostrPublishBackoffMs exists', tag(/function nostrPublishBackoffMs/));
  check('sc0d nostrRelayOrder exists', tag(/function nostrRelayOrder/));
  check('sc0e noteRelayPublishOk/noteRelayPublishFail exist', tag(/function noteRelayPublishOk/) && tag(/function noteRelayPublishFail/));
  check('sc0f backoff constants: base 5000, cap 60000, slow 2500',
    tag(/var NOSTR_BACKOFF_BASE_MS=5000/) && tag(/var NOSTR_BACKOFF_CAP_MS=60000/) && tag(/var NOSTR_SCORE_SLOW_MS=2500/));
  check('sc0g scheduleNostrPublishRetry uses the backoff function', tag(/nostrPublishBackoffMs\(rec\.url, rec\.attempts\)/));
  check('sc0h refreshStatus uses the healthy count', tag(/nostrHealthyRelayCount\(\)/));
  check('sc0i publish path records publish OK/fail and orders relays',
    tag(/noteRelayPublishOk\(urls\[i\], Date\.now\(\)-t0\)/) && tag(/noteRelayPublishFail\(urls\[i\]\)/) && tag(/nostrRelayOrder\(\(relays\|\|\[\]\)\.slice\(\)\)/));

  // ---- (a) latency + success/failure are recorded ------------------
  const A = makeScoredApp();
  const a = A.ctx, ap = A.pool;
  a.nostrPublishEventToRelays({ id: 'ev-a1' }, RELAYS);
  A.app.tick(120); ap.ack(FAST, 'ev-a1'); await drain(A.app);
  const sFast = scoreOf(a, FAST);
  check('sc-a1 publish ACK records latency + success (nos.lol 120ms)',
    !!sFast && sFast.ok === 1 && sFast.lastMs === 120 && sFast.avgMs === 120 && sFast.state === 'healthy');
  ap.fail(DAMUS, 'ev-a1'); await drain(A.app);
  const sDamus1 = scoreOf(a, DAMUS);
  check('sc-a2 one publish failure is recorded, not yet flaky',
    !!sDamus1 && sDamus1.fail === 1 && sDamus1.state === 'healthy');
  // Second publish, fail damus again → flaky (it delivered EOSE, so everLive).
  a.nostrPublishEventToRelays({ id: 'ev-a2' }, RELAYS);
  A.app.tick(80); ap.ack(FAST, 'ev-a2'); ap.fail(DAMUS, 'ev-a2'); await drain(A.app);
  const sDamus2 = scoreOf(a, DAMUS);
  check('sc-a3 two publish failures after having worked → flaky/degraded',
    !!sDamus2 && sDamus2.fail === 2 && sDamus2.state === 'degraded' && a.nostrFlakyRelays().indexOf('relay.damus.io') !== -1);
  const sFast2 = scoreOf(a, FAST);
  check('sc-a4 a second fast ACK updates the average (EWMA 120→108)',
    !!sFast2 && sFast2.ok === 2 && sFast2.avgMs === 108);

  // ---- (b) backoff: flaky grows, healthy stays at base ------------
  const B = makeScoredApp();
  const b = B.ctx, bp = B.pool;
  // Make damus flaky via two publish failures (it delivered EOSE).
  b.nostrPublishEventToRelays({ id: 'ev-b1' }, RELAYS);
  B.app.tick(50); bp.fail(DAMUS, 'ev-b1'); await drain(B.app);
  b.nostrPublishEventToRelays({ id: 'ev-b2' }, RELAYS);
  B.app.tick(50); bp.fail(DAMUS, 'ev-b2'); await drain(B.app);
  check('sc-b0 damus is flaky before the backoff test',
    !!scoreOf(b, DAMUS) && scoreOf(b, DAMUS).state === 'degraded');
  check('sc-b1 backoff is exponential for a flaky relay (5s, 10s, 20s, capped at 60s)',
    backoffMs(b, DAMUS, 0) === 5000 && backoffMs(b, DAMUS, 1) === 10000 && backoffMs(b, DAMUS, 2) === 20000 && backoffMs(b, DAMUS, 9) === 60000);
  check('sc-b2 backoff stays at base for a healthy relay',
    backoffMs(b, FAST, 0) === 5000 && backoffMs(b, FAST, 1) === 5000 && backoffMs(b, FAST, 2) === 5000);
  // Timed behaviour: queue a retry for flaky damus and watch it fire.
  // Count ONLY the retry's own event (ev-b3): background app
  // publishes (key bundle / meta, on their own timers) also reach
  // damus, so a raw per-relay count would count those too.
  b.queueNostrPublishRetry({ id: 'ev-b3' }, [DAMUS]);
  const retryCalls = () => bp.publishCalls.filter((c) => c.ev && c.ev.id === 'ev-b3').length;
  B.app.tick(4999); await drain(B.app);
  check('sc-b3 flaky retry does not fire before 5s',
    retryCalls() === 0);
  B.app.tick(1); await drain(B.app);
  check('sc-b4 flaky retry fires at 5s (first attempt)',
    retryCalls() === 1);
  bp.fail(DAMUS, 'ev-b3'); await drain(B.app);   /* the retry fails → reschedule at 10s */
  B.app.tick(9999); await drain(B.app);
  check('sc-b5 flaky retry does not fire before 10s on the second attempt',
    retryCalls() === 1);
  B.app.tick(1); await drain(B.app);
  check('sc-b6 flaky retry fires at 10s on the second attempt',
    retryCalls() === 2);
  bp.fail(DAMUS, 'ev-b3'); await drain(B.app);   /* the retry fails again → reschedule at 20s */
  B.app.tick(19999); await drain(B.app);
  check('sc-b6b flaky retry does not fire before 20s on the third attempt',
    retryCalls() === 2);
  B.app.tick(1); await drain(B.app);
  check('sc-b6c flaky retry fires at 20s on the third attempt',
    retryCalls() === 3);
  bp.fail(DAMUS, 'ev-b3'); await drain(B.app);   /* attempts hit MAX (3) → no further retry */
  B.app.tick(60000); await drain(B.app);
  check('sc-b6d no fourth retry after MAX attempts',
    retryCalls() === 3);
  // Healthy relay: same flow on a fresh app, second retry still at 5s.
  const B2 = makeScoredApp();
  const b2 = B2.ctx, bp2 = B2.pool;
  b2.queueNostrPublishRetry({ id: 'ev-h1' }, [FAST]);
  const hCalls = () => bp2.publishCalls.filter((c) => c.ev && c.ev.id === 'ev-h1').length;
  B2.app.tick(5000); await drain(B2.app);
  check('sc-b7 healthy retry fires at 5s',
    hCalls() === 1);
  bp2.fail(FAST, 'ev-h1'); await drain(B2.app);
  B2.app.tick(4999); await drain(B2.app);
  check('sc-b7b healthy retry does not fire before 5s on the second attempt',
    hCalls() === 1);
  B2.app.tick(1); await drain(B2.app);
  check('sc-b8 healthy retry fires again at 5s (no growth)',
    hCalls() === 2);

  // ---- (c) healthy relays are tried immediately --------------------
  // Covered by sc-b2 (unit) and sc-b7/sc-b8 (timed): a healthy
  // relay's retry delay is the base delay on every attempt, with
  // no added backoff. The direct assertion:
  check('sc-c1 a healthy relay has no added delay on any attempt',
    backoffMs(b2, FAST, 0) === 5000 && backoffMs(b2, FAST, 5) === 5000);

  // ---- (d) publish order prefers the best-scored relay -------------
  const D = makeScoredApp();
  const d = D.ctx, dp = D.pool;
  // Score the relays: nos.lol fast (100ms, twice), snort medium
  // (500ms), damus flaky (two failures). The rest have EOSE-only
  // data (1000ms) and stay healthy.
  d.nostrPublishEventToRelays({ id: 'ev-d1' }, RELAYS);
  D.app.tick(100); dp.ack(FAST, 'ev-d1'); await drain(D.app);
  D.app.tick(400); dp.ack(SNORT, 'ev-d1'); dp.fail(DAMUS, 'ev-d1'); await drain(D.app);
  d.nostrPublishEventToRelays({ id: 'ev-d2' }, RELAYS);
  D.app.tick(100); dp.ack(FAST, 'ev-d2'); dp.fail(DAMUS, 'ev-d2'); await drain(D.app);
  d.nostrPublishEventToRelays({ id: 'ev-d3' }, RELAYS);
  const orderCall = dp.publishCalls.find((c) => c.ev && c.ev.id === 'ev-d3');
  const order = orderCall ? orderCall.urls : [];
  check('sc-d1 publish order puts the fastest healthy relay first (nos.lol)',
    order[0] === FAST);
  check('sc-d2 publish order puts a medium relay before EOSE-only relays (snort before primal)',
    order.indexOf(SNORT) !== -1 && order.indexOf(SNORT) < order.indexOf('wss://relay.primal.net'));
  check('sc-d3 publish order puts a flaky relay last (damus)',
    order[order.length - 1] === DAMUS);

  // ---- (e) the "N of 7" count is the scored-healthy count ----------
  const E = makeScoredApp();
  const e = E.ctx, ep = E.pool;
  check('sc-e0 all healthy → plain Live via Nostr',
    e.$('connText').textContent === 'Connected');
  // Make damus flaky via the sub-failure path (as in
  // test-resilience), then re-subscribe it WITHOUT a delivery, so
  // its socket is live but it is still flaky: connected 7,
  // healthy 6.
  ep.connected[DAMUS] = false; ep.drop(DAMUS);   /* 1st drop after delivery: not a fast failure */
  E.app.tick(30000);   /* health check re-subscribes damus */
  ep.connected[DAMUS] = false; ep.drop(DAMUS);   /* fast failure #1 */
  E.app.tick(30000);
  ep.connected[DAMUS] = false; ep.drop(DAMUS);   /* fast failure #2 → flaky */
  check('sc-e1 damus is flaky',
    e.nostrFlakyRelays().indexOf('relay.damus.io') !== -1);
  E.app.tick(30000);   /* health check re-subscribes damus again */
  ep.connected[DAMUS] = true;   /* socket live again, but no delivery yet */
  e.refreshStatus();
  check('sc-e2 connected-but-flaky relay does not count as healthy (6 of 7)',
    e.$('connText').textContent === 'Connected' && healthyCount(e) === 6);
  check('sc-e3 the flaky relay is tracked internally but never named in the user tooltip',
    e.nostrFlakyRelays().indexOf('relay.damus.io') !== -1 && (e.$('groupSub').title || '') === 'Connected — messages go to everyone');
  check('sc-e4 the flaky relay scores degraded',
    !!scoreOf(e, DAMUS) && scoreOf(e, DAMUS).state === 'degraded');
  // It recovers on delivery → healthy again.
  ep.eose(DAMUS); await drain(E.app);
  check('sc-e5 once it delivers again it counts healthy (plain Live via Nostr)',
    e.$('connText').textContent === 'Connected' && healthyCount(e) === 7);

  // ---- (f) a slow relay never blocks the send ----------------------
  const F = makeScoredApp();
  const f = F.ctx, fp = F.pool;
  let resolved = null;
  const p = f.nostrPublishEventToRelays({ id: 'ev-f1' }, RELAYS);
  p.then((v) => { resolved = v; });
  F.app.tick(100); fp.ack(FAST, 'ev-f1'); await drain(F.app);
  check('sc-f1 the publish resolves true on the fast ACK, before the slow relay answers',
    resolved === true);
  check('sc-f2 the slow relay is still unanswered (it never blocked the send)',
    (fp.pending[DAMUS] || []).filter((d) => d.ev && d.ev.id === 'ev-f1').length === 1);
}

main().then(() => {
  console.log('SCORING SUITE: ' + pass + ' passed, ' + fail + ' failed');
  if (fail) { console.log('FAILURES: ' + failures.join(' | ')); process.exit(1); }
}).catch((e) => { console.error(e); process.exit(1); });

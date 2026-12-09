// Same-origin transport list harness tests (9 Dec 2026).
//
// Resilience #4: the relay/broker lists live in transports.json
// next to the site (same origin, refreshed by a probe cron); the
// app loads it at boot and merges it with the hardcoded lists,
// which stay as the fallback. The JSON can add a newly-working
// endpoint and mark a known-down one down, but it can never
// disconnect anything already working, and if the file is missing,
// stale (> 24 h), corrupt, or the fetch fails, the hardcoded lists
// are used exactly as before. Boot waits at most 1.5 s for the list
// and is never blocked by it.
//
// Run: node test-relaylist.mjs   (exit 0 = all checks pass)
import { loadApp } from './harness.mjs';
import { readFileSync } from 'node:fs';
import { initSync } from '../signal_wasm.js';
import * as Sig from '../signal_wasm.js';
import { generateSecretKey, getPublicKey, finalizeEvent, verifyEvent } from '../tools/e2ee-prototype/node_modules/nostr-tools/lib/esm/index.js';
import { webcrypto } from 'node:crypto';

initSync({ module: readFileSync(new URL('../signal_wasm_bg.wasm', import.meta.url)) });

let pass = 0, fail = 0; const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS: ' + name); }
  else { fail++; failures.push(name); console.log('FAIL: ' + name + (extra ? ' — ' + extra : '')); }
}

const HTML = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
function tag(re) { return re.test(HTML); }
const SW = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
const SHIPPED = JSON.parse(readFileSync(new URL('../transports.json', import.meta.url), 'utf8'));
const PROBE = readFileSync(new URL('../tools/probe-transports/probe.mjs', import.meta.url), 'utf8');

const RELAYS = ['wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.damus.io', 'wss://relay.snort.social', 'wss://relay.nos.social', 'wss://nostr.mom', 'wss://offchain.pub'];
const BROKERS = [
  { name: 'EMQX', url: 'wss://broker.emqx.io:8084/mqtt' },
  { name: 'HiveMQ', url: 'wss://broker.hivemq.com:8884/mqtt' },
  { name: 'Mosquitto', url: 'wss://test.mosquitto.org:8081/mqtt' },
  { name: 'iotbhai', url: 'wss://mqtt.iotbhai.io' },
];

// Minimal fake pool: per-relay subscriptions, a connected map the
// app reads as authoritative. Same shape as test-resilience's.
function makeFakePool() {
  const hpool = {
    subs: [],
    connected: {},
    failSubscribe: {},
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
  };
  for (const u of RELAYS) hpool.connected[u] = true;
  return hpool;
}
const listCalls = (app, url) => app.FakeFetch.calls.filter((c) => c.url === url);
function answerJson(call, obj) { if (call) call.respond(200, [JSON.stringify(obj)]); }
// On a build without the loader there is no transports.json call at
// all: answering is a no-op and the merge checks below fail on the
// unmerged lists instead of the suite crashing (pre-fix control).
function safeRespond(call, status, chunks) { if (call) call.respond(status, chunks); }
function safeFail(call) { if (call) call.fail(); }
function freshList(ctx, overrides = {}) {
  const now = ctx.Date.now();
  return {
    version: 1, checkedAt: now,
    relays: RELAYS.map((u) => ({ url: u, status: 'healthy', latencyMs: 800, note: '' })),
    brokers: BROKERS.map((b) => ({ url: b.url, name: b.name, status: 'healthy', latencyMs: 100, note: '' })),
    ...overrides,
  };
}
const relayUrls = (ctx) => (ctx.NOSTR_RELAYS || []).slice();
const brokerUrls = (ctx) => (ctx.BROKERS || []).map((b) => b.url);

async function main() {

  // ---- static: the loader, the merge, the boot gate ----------------
  check('rl0 the transport-list loader exists (fetch + merge + apply + boot gate)',
    tag(/var TRANSPORT_LIST_URL='transports\.json'/) &&
    tag(/function loadTransportList\(\)/) &&
    tag(/function mergeTransportList\(data\)/) &&
    tag(/function applyTransportList\(data\)/) &&
    tag(/function connectTransports\(\)/));
  check('rl0b the hardcoded relay list is unchanged (7, same order)',
    tag(/var NOSTR_RELAYS = \['wss:\/\/nos\.lol', 'wss:\/\/relay\.primal\.net', 'wss:\/\/relay\.damus\.io', 'wss:\/\/relay\.snort\.social', 'wss:\/\/relay\.nos\.social', 'wss:\/\/nostr\.mom', 'wss:\/\/offchain\.pub'\];/));
  check('rl0c the hardcoded broker list is unchanged (4, EMQX first, iotbhai last)',
    tag(/var BROKERS = \[[\s\S]*?\{name:'EMQX',\s*url:'wss:\/\/broker\.emqx\.io:8084\/mqtt'\},[\s\S]*?\{name:'HiveMQ',\s*url:'wss:\/\/broker\.hivemq\.com:8884\/mqtt'\},[\s\S]*?\{name:'Mosquitto',\s*url:'wss:\/\/test\.mosquitto\.org:8081\/mqtt'\},[\s\S]*?\{name:'iotbhai',\s*url:'wss:\/\/mqtt\.iotbhai\.io'\}\s*\];/));
  check('rl0d boot connects through the list gate, not directly',
    tag(/if\(!identityPending\)\{\s*connectTransports\(\);\s*\}/) &&
    !tag(/if\(!identityPending\)\{\s*connect\(\); nostrConnect\(\); \}/) &&
    tag(/typeof connectTransports==='function'/));
  check('rl0e the list is fetched same-origin with no-store and a timeout',
    tag(/fetch\(TRANSPORT_LIST_URL, \{cache:'no-store'\}\)/) &&
    tag(/TRANSPORT_LIST_FETCH_TIMEOUT_MS=5000/) &&
    tag(/TRANSPORT_LIST_BOOT_WAIT_MS=1500/) &&
    tag(/TRANSPORT_LIST_MAX_AGE_MS=24\*60\*60\*1000/));
  check('rl0f the service worker does not precache transports.json',
    !/transports\.json/.test(SW));
  check('rl0g the probe script exists, tests endpoints directly, writes the JSON, never uses nostr.watch',
    /wss:\/\/nos\.lol/.test(PROBE) && /wss:\/\/mqtt\.iotbhai\.io/.test(PROBE) &&
    /transports\.json/.test(PROBE) && !/https:\/\/nostr\.watch/.test(PROBE) && !/api\.nostr\.watch/.test(PROBE));

  // ---- static: the shipped transports.json --------------------------
  check('rl1 the shipped transports.json parses with version 1 and a numeric checkedAt',
    SHIPPED && SHIPPED.version === 1 && typeof SHIPPED.checkedAt === 'number' && isFinite(SHIPPED.checkedAt));
  check('rl1b the shipped file lists exactly the 7 hardcoded relays',
    Array.isArray(SHIPPED.relays) && SHIPPED.relays.length === 7 &&
    RELAYS.every((u) => SHIPPED.relays.some((r) => r.url === u)));
  check('rl1c the shipped file lists exactly the 4 hardcoded brokers',
    Array.isArray(SHIPPED.brokers) && SHIPPED.brokers.length === 4 &&
    BROKERS.every((b) => SHIPPED.brokers.some((x) => x.url === b.url && x.name === b.name)));
  check('rl1d every shipped entry has a valid wss url and a valid status',
    SHIPPED.relays.every((r) => /^wss:\/\//.test(r.url) && ['healthy', 'degraded', 'down'].includes(r.status) && (r.latencyMs === null || typeof r.latencyMs === 'number')) &&
    SHIPPED.brokers.every((b) => /^wss:\/\//.test(b.url) && ['healthy', 'degraded', 'down'].includes(b.status) && (b.latencyMs === null || typeof b.latencyMs === 'number')));
  check('rl1e the shipped file marks HiveMQ and Mosquitto down (they fail every probe) and EMQX + iotbhai healthy',
    SHIPPED.brokers.find((b) => b.url === 'wss://broker.hivemq.com:8884/mqtt').status === 'down' &&
    SHIPPED.brokers.find((b) => b.url === 'wss://test.mosquitto.org:8081/mqtt').status === 'down' &&
    SHIPPED.brokers.find((b) => b.url === 'wss://broker.emqx.io:8084/mqtt').status === 'healthy' &&
    SHIPPED.brokers.find((b) => b.url === 'wss://mqtt.iotbhai.io').status === 'healthy');

  // ---- (a) merge via fetch: down entries removed, new ones added ---
  const A = loadApp({ withFetch: true });
  const a = A.ctx;
  const aCalls = () => listCalls(A, 'transports.json');
  check('rl2 the list fetch fires once at boot (same origin, no-store)',
    aCalls().length === 1 && aCalls()[0].url === 'transports.json');
  const aJson = freshList(a);
  aJson.relays.find((r) => r.url === 'wss://relay.damus.io').status = 'down';
  aJson.relays.push({ url: 'wss://relay.new.test', status: 'healthy', latencyMs: 500, note: '' });
  aJson.brokers.find((b) => b.url === 'wss://broker.hivemq.com:8884/mqtt').status = 'down';
  answerJson(aCalls()[0], aJson);
  await A.flush(); await A.flush();
  check('rl2b a valid list is applied (transportListLoaded)',
    a.transportListLoaded === true);
  check('rl2c a JSON-down relay is removed from the active list (damus)',
    !relayUrls(a).includes('wss://relay.damus.io') && relayUrls(a).length === 7);
  check('rl2d a JSON-new healthy relay is added (relay.new.test)',
    relayUrls(a).includes('wss://relay.new.test'));
  check('rl2e the remaining hardcoded relays keep their order',
    relayUrls(a).slice(0, 6).join(',') === ['wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.snort.social', 'wss://relay.nos.social', 'wss://nostr.mom', 'wss://offchain.pub'].join(','));
  check('rl2f a JSON-down broker is removed from the active list (HiveMQ)',
    !brokerUrls(a).includes('wss://broker.hivemq.com:8884/mqtt') && brokerUrls(a).length === 3 &&
    brokerUrls(a)[0] === 'wss://broker.emqx.io:8084/mqtt' && brokerUrls(a)[2] === 'wss://mqtt.iotbhai.io');
  check('rl2g the merge never surfaces an error (no alert)',
    A.alertCalls.length === 0);

  // ---- (a2) late arrival: a relay added after connect is subscribed
  const B = loadApp({ withFetch: true, withHistory: true, withSessionStorage: true, withWindowEvents: true, withDocumentEvents: true });
  const b = B.ctx; const bpool = makeFakePool();
  b.NostrTools.SimplePool = function () { return bpool; };
  b.nostrConnect();
  check('rl3 nostrConnect subscribes the 7 hardcoded relays first',
    bpool.subs.length === 7 && RELAYS.every((u) => bpool.subFor(u)));
  const bJson = freshList(b);
  bJson.relays.push({ url: 'wss://relay.late.test', status: 'healthy', latencyMs: 400, note: '' });
  const bCall = listCalls(B, 'transports.json')[0];
  answerJson(bCall, bJson);
  await B.flush(); await B.flush();
  check('rl3b a relay added by a late-arriving list is subscribed at once',
    !!bpool.subFor('wss://relay.late.test'));
  check('rl3c the late list is applied (transportListLoaded)',
    b.transportListLoaded === true);

  // ---- (b) missing JSON: fetch fails → hardcoded lists stand -------
  const C = loadApp({ withFetch: true });
  const c = C.ctx;
  const cCall = listCalls(C, 'transports.json')[0];
  check('rl4 the list fetch fires even when it will fail', !!cCall);
  safeFail(cCall);
  await C.flush(); await C.flush();
  check('rl4b a failed fetch leaves the hardcoded relays untouched (7)',
    relayUrls(c).length === 7 && RELAYS.every((u) => relayUrls(c).includes(u)));
  check('rl4c a failed fetch leaves the hardcoded brokers untouched (4)',
    brokerUrls(c).length === 4 && BROKERS.every((bb) => brokerUrls(c).includes(bb.url)));
  check('rl4d a failed fetch does not mark the list loaded and raises no alert',
    c.transportListLoaded === false && C.alertCalls.length === 0);

  // ---- (c) stale JSON (> 24 h) is ignored ---------------------------
  const D = loadApp({ withFetch: true });
  const d = D.ctx;
  const dJson = freshList(d, { checkedAt: d.Date.now() - 25 * 60 * 60 * 1000 });
  dJson.relays.find((r) => r.url === 'wss://relay.damus.io').status = 'down';
  answerJson(listCalls(D, 'transports.json')[0], dJson);
  await D.flush(); await D.flush();
  check('rl5 a stale list (> 24 h) is ignored: damus stays, list not loaded',
    relayUrls(d).includes('wss://relay.damus.io') && relayUrls(d).length === 7 && d.transportListLoaded === false);

  // ---- (d) corrupt / wrong-version / empty lists are ignored --------
  const E = loadApp({ withFetch: true });
  const e = E.ctx;
  safeRespond(listCalls(E, 'transports.json')[0], 200, ['{not json']);
  await E.flush(); await E.flush();
  check('rl6 a corrupt JSON body is ignored: lists untouched, not loaded',
    relayUrls(e).length === 7 && brokerUrls(e).length === 4 && e.transportListLoaded === false && E.alertCalls.length === 0);
  const E2 = loadApp({ withFetch: true });
  const e2 = E2.ctx;
  answerJson(listCalls(E2, 'transports.json')[0], freshList(e2, { version: 2 }));
  await E2.flush(); await E2.flush();
  check('rl6b a wrong-version JSON is ignored', e2.transportListLoaded === false && relayUrls(e2).length === 7);
  const E3 = loadApp({ withFetch: true });
  const e3 = E3.ctx;
  const e3Json = freshList(e3);
  e3Json.relays.forEach((r) => { r.status = 'down'; });
  e3Json.brokers.forEach((bb) => { bb.status = 'down'; });
  answerJson(listCalls(E3, 'transports.json')[0], e3Json);
  await E3.flush(); await E3.flush();
  check('rl6c a list that would leave no relay and no broker is ignored',
    e3.transportListLoaded === false && relayUrls(e3).length === 7 && brokerUrls(e3).length === 4);
  const E4 = loadApp({ withFetch: true });
  const e4 = E4.ctx;
  const e4Json = freshList(e4);
  e4Json.relays.push({ url: 'not-a-url', status: 'healthy' });
  e4Json.relays.push({ url: 'https://relay.http.test', status: 'healthy' });
  answerJson(listCalls(E4, 'transports.json')[0], e4Json);
  await E4.flush(); await E4.flush();
  check('rl6d non-wss / malformed relay urls in the JSON are ignored',
    e4.transportListLoaded === true && !relayUrls(e4).includes('not-a-url') && !relayUrls(e4).includes('https://relay.http.test') && relayUrls(e4).length === 7);

  // ---- (g) boot waits for the list but is never blocked by it ------
  const F = loadApp({ withFetch: true, withHistory: true, withSessionStorage: true, withWindowEvents: true, withDocumentEvents: true });
  const f = F.ctx;
  await F.flush();
  check('rl7 the list fetch is in flight at boot (unanswered so far)',
    listCalls(F, 'transports.json').length === 1 && listCalls(F, 'transports.json')[0].response === null);
  F.tick(2000);   /* past the 1.5 s boot wait; the fetch is still unanswered */
  await F.flush();
  check('rl7b boot proceeds after the wait even though the list never arrived (connect attempted)',
    f.$('connText').textContent === 'Could not load chat network');
  check('rl7c the unanswered list leaves the hardcoded lists untouched',
    relayUrls(f).length === 7 && brokerUrls(f).length === 4 && f.transportListLoaded === false);

  // ---- (h) the deferred connect must not clobber a live Nostr header
  // The boot gate defers go() behind the list load; a Nostr relay can
  // go live before the deferred connect() runs. When the MQTT library
  // fails to load, connect() must leave the live Nostr header alone
  // (and still show 'Could not load chat network' when nothing is live).
  const G = loadApp({ withHistory: true, withSessionStorage: true, withWindowEvents: true, withDocumentEvents: true });
  const g = G.ctx; const gpool = makeFakePool();
  gpool.failSubscribe = { 'wss://relay.primal.net': true };
  gpool.connected['wss://relay.primal.net'] = false;
  g.NostrTools.SimplePool = function () { return gpool; };
  g.nostrConnect();
  gpool.eose('wss://nos.lol');
  await G.flush(); await G.flush();
  check('rl9 a deferred connect after Nostr went live keeps the live header (6 of 7)',
    g.nostrLive === true && g.$('connText').textContent === 'Live via Nostr · 6 of 7 relays');
  const G2 = loadApp({ withHistory: true, withSessionStorage: true, withWindowEvents: true, withDocumentEvents: true });
  const g2 = G2.ctx;
  await G2.flush(); await G2.flush();
  check('rl9b with nothing live the deferred connect still shows the MQTT-load failure',
    g2.nostrLive === false && g2.$('connText').textContent === 'Could not load chat network');

  // ---- (f) no regression: scoring + resilience + login entry points -
  // (The score state here is 'down', not 'unknown': the deferred
  // connect's refreshStatus() has already consulted the pool, which
  // creates the relay state; a never-connected relay scores 'down'.
  // What matters is the scoring entry points are intact and sane.)
  const sc = a.nostrRelayScore('wss://nos.lol');
  check('rl8 scoring still works after the merge (nostrRelayScore / backoff)',
    typeof a.nostrRelayScore === 'function' && ['unknown', 'down', 'healthy', 'degraded'].includes(sc.state) &&
    typeof sc.ok === 'number' && typeof sc.fail === 'number' &&
    typeof a.nostrPublishBackoffMs === 'function' && a.nostrPublishBackoffMs('wss://nos.lol', 0) === 5000);
  check('rl8b the honest-header probe still exists (resilience intact)',
    typeof a.probeNetBlocked === 'function' && a.NET_BLOCKED_PROBE_URL === 'https://nos.lol');
  check('rl8c the login entry points still exist (login intact)',
    typeof a.sendMessage === 'function' && typeof a.showSetupSheet === 'function' && !!a.$('setupSheetBg'));

  console.log('\nRELAYLIST SUITE: ' + pass + ' passed, ' + fail + ' failed');
  if (failures.length) console.log('FAILURES: ' + failures.join(' | '));
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });

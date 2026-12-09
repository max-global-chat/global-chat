// Counter-on-the-server harness tests (10 Dec 2026).
//
// The 4-char code counter moved from the Cloudflare Worker to the
// app's own server API (POST /api/codes, tools/server-api), so the
// app depends on nothing outside this project. The encoding is the
// SAME permutation the worker used (seq 1 -> "1NTP", same rude
// blocklist), so existing codes stay valid and new codes continue
// the same namespace. The server allocates atomically (one
// UPDATE ... LAST_INSERT_ID row, one integer of state) and the app
// reads the counter from the server API base (transports.json
// "api", same source as the server leg) — no worker URL anywhere
// in the app. A provisional code is still the fallback when the
// server is unreachable, and the request is retried in the
// background.
//
// The PHP encoding is run LIVE here (php-cli is installed on the
// build machine): the same seqs are coded by the app's seqToCode
// and by the PHP xg_code_for_seq, and must agree exactly —
// including every rude code's seq. The MySQL allocation itself
// cannot run here (no MySQL on the build machine), so atomicity
// is checked statically (single UPDATE, no read-then-write) and
// the live two-POST check is a deploy-time step (see README).
//
// Run: node test-counter.mjs   (exit 0 = all checks pass)
import { loadApp } from './harness.mjs';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let pass = 0, fail = 0, skip = 0; const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS: ' + name); }
  else { fail++; failures.push(name); console.log('FAIL: ' + name + (extra ? ' — ' + extra : '')); }
}
function checkSkip(name, why) { skip++; console.log('SKIP: ' + name + ' — ' + why); }

const HTML = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
function tag(re) { return re.test(HTML); }
const WORKER = readFileSync(new URL('../tools/counter-worker/worker.js', import.meta.url), 'utf8');
const API_PHP = readFileSync(new URL('../tools/server-api/api.php', import.meta.url), 'utf8');
const LIB_PHP = readFileSync(new URL('../tools/server-api/lib.php', import.meta.url), 'utf8');
const SCHEMA_CODES = readFileSync(new URL('../tools/server-api/schema-codes.sql', import.meta.url), 'utf8');
const API_README = readFileSync(new URL('../tools/server-api/README.md', import.meta.url), 'utf8');
const LIB_PATH = fileURLToPath(new URL('../tools/server-api/lib.php', import.meta.url));
const API = 'https://spry-lightseagreen-eel-67.hostingersite.com/api';
const RELAYS = ['wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.damus.io', 'wss://relay.snort.social', 'wss://relay.nos.social', 'wss://nostr.mom', 'wss://offchain.pub'];
const BROKERS = [
  { name: 'EMQX', url: 'wss://broker.emqx.io:8084/mqtt' },
  { name: 'HiveMQ', url: 'wss://broker.hivemq.com:8884/mqtt' },
  { name: 'Mosquitto', url: 'wss://test.mosquitto.org:8081/mqtt' },
  { name: 'iotbhai', url: 'wss://mqtt.iotbhai.io' },
];

// Minimal fake Nostr pool (same shape as test-server-api's).
function makePool() {
  const pool = {
    mode: 'up', subs: [], connected: {},
    subscribeMany(relays, filters, params) {
      const url = relays[0];
      const rec = { url, filters, params, closed: false };
      this.subs.push(rec);
      return { close() { rec.closed = true; } };
    },
    publish(relays, ev) {
      if (this.mode === 'down') return Promise.reject(new Error('relay down'));
      return Promise.resolve(relays.map((r) => ({ ok: true, relay: r })));
    },
    listConnectionStatus() {
      const m = new Map();
      for (const u of Object.keys(this.connected)) m.set(u, !!this.connected[u]);
      return m;
    },
    subFor(url) { return this.subs.find((s) => s.url === url && !s.closed); },
    eose(url) { const s = this.subFor(url); if (s) s.params.oneose && s.params.oneose(); },
    drop(url) { const s = this.subFor(url); if (s) { s.closed = true; s.params.onclose && s.params.onclose(['socket closed']); } },
  };
  for (const u of RELAYS) pool.connected[u] = true;
  return pool;
}

// One member: stubbed transports, a fetch wrapper that records
// method/body (the FakeFetch call itself only records the URL).
// No gc_user_code_v1 seed — a fresh member starts PROVISIONAL,
// which is exactly the state the counter upgrade acts on.
let memberN = 0;
function makeMember(opts = {}) {
  memberN++;
  const seeds = { ...(opts.seedLocalStorage || {}) };
  if (!seeds.gc_display_name) seeds.gc_display_name = 'CTUser-' + memberN;
  if (!seeds.gc_uid) seeds.gc_uid = 'u_ct_' + memberN;
  const app = loadApp({ withFetch: true, withHistory: true, withSessionStorage: true, withWindowEvents: true, withDocumentEvents: true, ...opts, seedLocalStorage: seeds });
  const ctx = app.ctx;
  const out = [];
  ctx.publish = (topic, obj) => { out.push({ via: 'mqtt', topic, obj }); return true; };
  const seen = [];
  const realFetch = app.FakeFetch;
  ctx.fetch = (url, fopts) => {
    const before = realFetch.calls.length;
    const p = realFetch(url);
    const call = realFetch.calls[before] || null;
    seen.push({ url, opts: fopts || {}, call });
    return p;
  };
  ctx.client = { connected: true };
  ctx.nostrPool = makePool();
  return { app, ctx, out, seen };
}
async function drainUntil(m, pred, tries = 150) {
  for (let i = 0; i < tries; i++) {
    await m.app.flush();
    if (pred()) return true;
  }
  return pred();
}
// Answer the transports.json fetch (fired at parse, before the
// ctx.fetch wrapper is installed — answered through the raw
// FakeFetch calls, like the relaylist suite does).
async function answerTransports(m, api) {
  const call = m.app.FakeFetch.calls.find((c) => c.url === 'transports.json');
  if (!call) return false;
  const doc = {
    version: 1, checkedAt: m.ctx.Date.now(),
    relays: RELAYS.map((u) => ({ url: u, status: 'healthy', latencyMs: 800, note: '' })),
    brokers: BROKERS.map((b) => ({ url: b.url, name: b.name, status: 'healthy', latencyMs: 100, note: '' })),
  };
  if (api !== undefined) doc.api = api;
  call.respond(200, [JSON.stringify(doc)]);
  await drainUntil(m, () => m.ctx.transportListLoaded === true);
  return true;
}
const codeCalls = (m) => m.seen.filter((c) => typeof c.url === 'string' && c.url.indexOf('/codes') !== -1);
function answerCode(m, entry, status, obj) {
  if (entry && entry.call) entry.call.respond(status, [JSON.stringify(obj)]);
}
// Run the PHP encoder for a list of seqs (php reads the program
// from stdin). Returns {seq: code} or null when php is missing.
function phpCodes(seqs) {
  const script = `<?php require ${JSON.stringify(LIB_PATH)}; $seqs = json_decode(${JSON.stringify(JSON.stringify(seqs))}, true); $out = array(); foreach ($seqs as $q) { $out[(string)$q] = xg_code_for_seq((int)$q); } echo json_encode($out);`;
  try {
    const out = execFileSync('php', [], { input: script, encoding: 'utf8', timeout: 20000, maxBuffer: 1024 * 1024 });
    return JSON.parse(out);
  } catch (e) {
    return null;
  }
}
function phpAvailable() {
  try { execFileSync('php', ['-v'], { encoding: 'utf8', timeout: 10000 }); return true; }
  catch (e) { return false; }
}
// Extract a quoted string list from source (the rude blocklist).
// Comments are stripped first: the '0000' note inside the list
// quotes '0000' in prose, and must not count as a second entry.
function extractList(src, varRe) {
  const m = src.match(varRe);
  if (!m) return null;
  const body = m[1].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  return [...body.matchAll(/'([0-9A-Z]{4})'/g)].map((x) => x[1]);
}

async function main() {

  // ---- static: no worker left in the app ---------------------------
  check('ct0a no Cloudflare worker URL and no COUNTER_URL anywhere in index.html',
    !/workers\.dev/.test(HTML) && !/COUNTER_URL/.test(HTML) && !/global-chat-codes/.test(HTML));
  check('ct0b the counter comment describes the server API, not a worker',
    /The counter lives on our own server API now \(POST \/codes/.test(HTML) &&
    /same base as the server leg/.test(HTML));
  check('ct0c UserCode._attempt uses serverFetch(\'/codes\') and handles a null (leg off / timeout)',
    tag(/return serverFetch\('\/codes', \{method:'POST'\}\)/) &&
    tag(/if\(!res\) throw new Error\('counter unavailable'\)/) &&
    tag(/if\(res\.status===409\)\{ self\._exhausted=true; return false; \}/));
  check('ct0d requestFromCounter guards on the server leg and retries (not drops) when the list has not loaded yet',
    tag(/if\(!serverApiOn\(\)\)\{/) &&
    tag(/this\._scheduleRetry\(\);\s*return Promise\.resolve\(false\);/) &&
    tag(/The transport list has not loaded yet/) &&
    !/if\(!COUNTER_URL/.test(HTML));
  check('ct0e boot asks the counter whenever the code is provisional (no COUNTER_URL gate)',
    tag(/boot:function\(\)\{\s*this\._ensure\(\);\s*if\(this\._state\.provisional\) this\.requestFromCounter\(\);/));

  // ---- static: the PHP endpoint ------------------------------------
  check('ct1a api.php routes POST /api/codes and returns {ok, seq}',
    /POST.*'codes'/.test(API_PHP) && /\$seg\(0\) === 'codes'/.test(API_PHP) &&
    /xg_alloc_code_seq/.test(API_PHP) && /'seq' => \(int\)\$got\['seq'\]/.test(API_PHP));
  check('ct1b the endpoint is anonymous and rate-limited per IP (10/min), 409 on exhaustion',
    /xg_rate_limit\('ip:' \. xg_client_ip\(\), 10, 60\)/.test(API_PHP) &&
    /xg_error\(409, 'exhausted'/.test(API_PHP) &&
    !/xg_token_account/.test((API_PHP.match(/\$seg\(0\) === 'codes'[\s\S]*?xg_json\(array\('ok' => true, 'seq'/) || [''])[0]));
  check('ct1c lib.php carries the worker-exact encoding constants (MOD, MULTIPLIER, OFFSET, alphabet)',
    /XG_CODE_MOD', 1679616/.test(LIB_PHP) && /XG_CODE_MULTIPLIER', 1138573/.test(LIB_PHP) &&
    /XG_CODE_OFFSET', 618576/.test(LIB_PHP) && /XG_CODE_ALPHABET', '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'/.test(LIB_PHP));
  check('ct1d lib.php has xg_code_for_seq with the same permutation as the worker',
    /function xg_code_for_seq\(\$seq\)/.test(LIB_PHP) &&
    /\$n = \(\$seq \* XG_CODE_MULTIPLIER \+ XG_CODE_OFFSET\) % XG_CODE_MOD/.test(LIB_PHP) &&
    /str_pad\(\$s, 4, '0', STR_PAD_LEFT\)/.test(LIB_PHP));
  check('ct1e allocation is one atomic UPDATE with LAST_INSERT_ID (no read-then-write) and burns rude seqs in a loop',
    /UPDATE counter_state SET seq = LAST_INSERT_ID\(seq \+ 1\) WHERE id = 1/.test(LIB_PHP) &&
    /SELECT LAST_INSERT_ID\(\) AS s/.test(LIB_PHP) &&
    /if \(!xg_code_is_rude\(xg_code_for_seq\(\$seq\)\)\) return array\('seq' => \$seq\)/.test(LIB_PHP) &&
    !/SELECT seq FROM counter_state/.test(LIB_PHP));
  check('ct1f the allocator fails closed when the counter row is missing (never auto-creates at 0)',
    /if \(\$st->rowCount\(\) === 0\) return null;/.test(LIB_PHP) &&
    /never\s+auto-created/i.test(LIB_PHP) &&
    !/INSERT INTO counter_state/.test(LIB_PHP));
  check('ct1g the allocator refuses at the namespace bound (seq >= 1679616 -> exhausted)',
    /if \(\$seq >= XG_CODE_MOD\) return array\('exhausted' => true\)/.test(LIB_PHP));
  check('ct1h schema-codes.sql creates counter_state (id, seq) and seeds only with INSERT IGNORE',
    /CREATE TABLE IF NOT EXISTS counter_state/.test(SCHEMA_CODES) &&
    /id TINYINT UNSIGNED NOT NULL PRIMARY KEY/.test(SCHEMA_CODES) &&
    /seq BIGINT UNSIGNED NOT NULL DEFAULT 0/.test(SCHEMA_CODES) &&
    /INSERT IGNORE INTO counter_state/.test(SCHEMA_CODES) &&
    !/ON DUPLICATE KEY UPDATE seq/.test(SCHEMA_CODES));
  check('ct1i the README documents the counter (endpoint, seeding, +1000 margin, live two-POST check)',
    /POST \/api\/codes/.test(API_README) && /schema-codes\.sql/.test(API_README) &&
    /\+ 1000/.test(API_README) && /two rapid/.test(API_README) &&
    /INSERT IGNORE INTO counter_state/.test(API_README));
  check('ct1j no real config.php exists in the tree',
    (() => { try { readFileSync(new URL('../tools/server-api/config.php', import.meta.url), 'utf8'); return false; } catch (e) { return true; } })());

  // ---- the rude list: PHP, app and worker must agree exactly ------
  const appRude = extractList(HTML, /var CODE_RUDE=\[([\s\S]*?)\];/);
  const phpRude = extractList(LIB_PHP, /\$xg_code_rude = array\(([\s\S]*?)\);/);
  const workerRude = extractList(WORKER, /const RUDE = new Set\(\[([\s\S]*?)\]\);/);
  check('ct2a the rude blocklist is identical in the app, the PHP and the worker (same words, same order)',
    !!appRude && !!phpRude && !!workerRude &&
    appRude.length === 33 && phpRude.length === 33 && workerRude.length === 33 &&
    appRude.join(',') === phpRude.join(',') && appRude.join(',') === workerRude.join(','));

  // ---- live: the PHP encoder agrees with the app's encoder --------
  const A = makeMember();
  await answerTransports(A, API);
  const probeSeqs = [1, 2, 3, 42, 100, 1000, 1679615];
  // every rude code's seq (via the app's own inverse) — the PHP
  // encoder must reproduce the rude code at exactly that seq
  for (const w of (appRude || [])) {
    try { const s = A.ctx.codeToSeq(w); if (s >= 1 && s < 1679616 && !probeSeqs.includes(s)) probeSeqs.push(s); } catch (e) {}
  }
  // seq 1214832 maps to '0000' (the burned all-zero code)
  if (!probeSeqs.includes(1214832)) probeSeqs.push(1214832);
  check('ct3a setup: the app encodes seq 1 as "1NTP" and seq 1214832 as "0000"',
    A.ctx.seqToCode(1) === '1NTP' && A.ctx.seqToCode(1214832) === '0000');
  if (!phpAvailable()) {
    checkSkip('ct3b PHP encoder agrees with the app encoder on all probe seqs (incl. every rude seq)', 'php is not installed on this machine');
    checkSkip('ct3c PHP encoder reproduces every rude code at its own seq', 'php is not installed on this machine');
  } else {
    const got = phpCodes(probeSeqs);
    let allMatch = !!got;
    let mismatch = '';
    if (got) {
      for (const s of probeSeqs) {
        const want = A.ctx.seqToCode(s);
        if (got[String(s)] !== want) { allMatch = false; mismatch = 'seq ' + s + ': php=' + got[String(s)] + ' app=' + want; break; }
      }
    }
    check('ct3b PHP encoder agrees with the app encoder on all probe seqs (incl. every rude seq)', allMatch, mismatch);
    let rudeMatch = !!got;
    if (got) {
      for (const w of (appRude || [])) {
        const s = A.ctx.codeToSeq(w);
        if (got[String(s)] !== w) { rudeMatch = false; break; }
      }
    }
    check('ct3c PHP encoder reproduces every rude code at its own seq', rudeMatch);
  }

  // ---- live: a fresh member upgrades from the server counter -------
  const B = makeMember();
  check('ct4a a fresh member starts provisional (no code yet)',
    B.ctx.UserCode.isProvisional() === true && /^[0-9A-Z]{4}$/.test(B.ctx.UserCode.code()));
  await answerTransports(B, API);
  // boot may have fired while the leg was off (retry scheduled) or
  // after it came on — either way, a /codes call must appear.
  await drainUntil(B, () => codeCalls(B).length > 0);
  if (codeCalls(B).length === 0) {
    B.app.tick(60000); // the retry timer (leg was off at boot)
    await drainUntil(B, () => codeCalls(B).length > 0);
  }
  const bCalls = codeCalls(B);
  check('ct4b the counter request is a POST to the server API /codes (not the worker)',
    bCalls.length >= 1 && bCalls[0].url === API + '/codes' && bCalls[0].opts.method === 'POST');
  check('ct4c the counter request carries no account token and no body (anonymous, no personal data)',
    bCalls.length >= 1 && !(bCalls[0].opts.headers && bCalls[0].opts.headers.Authorization) &&
    (bCalls[0].opts.body === undefined || bCalls[0].opts.body === null));
  answerCode(B, bCalls[0], 200, { ok: true, seq: 42 });
  await drainUntil(B, () => !B.ctx.UserCode.isProvisional());
  check('ct4d answering {seq: 42} upgrades the member to the real code',
    B.ctx.UserCode.code() === B.ctx.seqToCode(42) && B.ctx.UserCode.isProvisional() === false);
  check('ct4e the real code is persisted (localStorage), so the next boot does not ask again',
    JSON.parse(B.app.ls('gc_user_code_v1') || 'null').code === B.ctx.seqToCode(42) &&
    JSON.parse(B.app.ls('gc_user_code_v1') || 'null').provisional === false);

  // seq 1 -> "1NTP" end to end.
  const C = makeMember();
  await answerTransports(C, API);
  await drainUntil(C, () => codeCalls(C).length > 0);
  if (codeCalls(C).length === 0) { C.app.tick(60000); await drainUntil(C, () => codeCalls(C).length > 0); }
  answerCode(C, codeCalls(C)[0], 200, { ok: true, seq: 1 });
  await drainUntil(C, () => !C.ctx.UserCode.isProvisional());
  check('ct4f seq 1 upgrades to "1NTP" end to end',
    C.ctx.UserCode.code() === '1NTP' && C.ctx.UserCode.isProvisional() === false);

  // ---- live: rude seq, exhaustion, failure -------------------------
  const D = makeMember();
  await answerTransports(D, API);
  await drainUntil(D, () => codeCalls(D).length > 0);
  if (codeCalls(D).length === 0) { D.app.tick(60000); await drainUntil(D, () => codeCalls(D).length > 0); }
  const rudeSeq = D.ctx.codeToSeq('SHIT');
  answerCode(D, codeCalls(D)[0], 200, { ok: true, seq: rudeSeq });
  // the app must burn this attempt and ask again (never adopt a rude code)
  await drainUntil(D, () => codeCalls(D).length > 1);
  check('ct5a a rude seq from the server is rejected and the app asks again (never adopts it)',
    codeCalls(D).length >= 2 && D.ctx.UserCode.isProvisional() === true);
  answerCode(D, codeCalls(D)[1], 200, { ok: true, seq: 42 });
  await drainUntil(D, () => !D.ctx.UserCode.isProvisional());
  check('ct5b the re-requested clean seq is adopted',
    D.ctx.UserCode.code() === D.ctx.seqToCode(42) && D.ctx.UserCode.isProvisional() === false);

  const E = makeMember();
  await answerTransports(E, API);
  await drainUntil(E, () => codeCalls(E).length > 0);
  if (codeCalls(E).length === 0) { E.app.tick(60000); await drainUntil(E, () => codeCalls(E).length > 0); }
  answerCode(E, codeCalls(E)[0], 409, { ok: false, error: 'exhausted' });
  await E.app.flush(); await E.app.flush();
  check('ct5c a 409 sets the exhausted flag and the member keeps the provisional code (no crash, no alert)',
    E.ctx.UserCode.isExhausted() === true && E.ctx.UserCode.isProvisional() === true && E.app.alertCalls.length === 0);

  // server unreachable: the fetch fails, the code stays
  // provisional, and a retry is scheduled (fires after 60 s).
  const F = makeMember();
  await answerTransports(F, API);
  await drainUntil(F, () => codeCalls(F).length > 0);
  if (codeCalls(F).length === 0) { F.app.tick(60000); await drainUntil(F, () => codeCalls(F).length > 0); }
  const fCall = codeCalls(F)[0];
  if (fCall && fCall.call) fCall.call.fail();
  await F.app.flush(); await F.app.flush();
  check('ct5d a failed counter fetch leaves the provisional code in place (no crash, no alert)',
    F.ctx.UserCode.isProvisional() === true && F.app.alertCalls.length === 0);
  F.app.tick(60000);
  await drainUntil(F, () => codeCalls(F).length > 1);
  check('ct5e after a failure the retry timer fires and asks again',
    codeCalls(F).length >= 2);

  // ---- live: no server configured ----------------------------------
  const G = makeMember();
  await answerTransports(G, undefined);
  const gP = G.ctx.UserCode.requestFromCounter();
  await gP;
  await G.app.flush(); await G.app.flush();
  check('ct6a with no server configured, no counter request is made at all (no fetch, no crash, no alert)',
    codeCalls(G).length === 0 && G.ctx.UserCode.isProvisional() === true && G.app.alertCalls.length === 0);
  // ...but the retry is scheduled, so a later server (list reload)
  // still gets asked: tick 60 s with the leg now on.
  G.ctx.serverApiBase = API;
  G.app.tick(60000);
  await drainUntil(G, () => codeCalls(G).length > 0);
  check('ct6b the scheduled retry asks once the server appears (nothing is silently dropped)',
    codeCalls(G).length >= 1 && codeCalls(G)[0].url === API + '/codes');

  // ---- no regression: the server leg and login still exist ---------
  const H = makeMember();
  check('ct7a the server leg entry points still exist (leg intact)',
    typeof H.ctx.serverApiOn === 'function' && typeof H.ctx.serverFetch === 'function' &&
    typeof H.ctx.serverPublishMessage === 'function' && typeof H.ctx.serverPollTick === 'function' &&
    typeof H.ctx.serverRegister === 'function' && typeof H.ctx.serverLogin === 'function');
  check('ct7b the login entry points still exist (login intact)',
    typeof H.ctx.sendMessage === 'function' && typeof H.ctx.showSetupSheet === 'function' && !!H.ctx.$('setupSheetBg'));
  check('ct7c the code helpers still exist (seqToCode / codeToSeq / provisional)',
    typeof H.ctx.seqToCode === 'function' && typeof H.ctx.codeToSeq === 'function' &&
    typeof H.ctx.provisionalCodeFor === 'function' && H.ctx.seqToCode(1) === '1NTP');

  console.log(`\ncounter: ${pass} passed, ${fail} failed${skip ? ', ' + skip + ' skipped' : ''}${fail ? ' — ' + failures.join(' | ') : ''}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('counter harness crashed:', e); process.exit(1); });

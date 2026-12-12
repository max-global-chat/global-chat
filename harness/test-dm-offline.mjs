// DM offline-delivery harness tests (9 Dec 2026).
//
// The user-reported bug: a DM sent while the recipient was offline
// NEVER arrived — not even when the recipient came back online.
// Group messages do not have this problem (relays store them; a
// late joiner backfills the last ~100). The fix (Stream 1, same
// date, index.html only) closed four holes that stranded DM
// messages as permanent locked placeholders:
//   (1) background keydists arriving before their bundle were
//       DROPPED (relays return backfill newest-first, so the
//       keydist routinely arrives first);
//   (2) seenBundleKeys lived only in memory, so one sender reload
//       burned the 36h previous-key grace via a double rotation
//       (boot rotation + join rotation);
//   (3) background backfill shared ONE limit:100 filter across all
//       background rooms, so a DM's events could be crowded out;
//   (4) no re-subscribe when a Nostr socket dies silently.
//
// This file simulates the offline/online transitions with a fake
// relay store: every Nostr event any member publishes lands in
// `relay.events` in publish order, and "coming online" is a
// backfill delivered newest-first, the way real relays answer.
// Nothing here touches the live site or the real repo.
//
// Run: node test-dm-offline.mjs   (exit 0 = all checks pass)
import { loadApp } from './harness.mjs';
import { readFileSync } from 'node:fs';
import { initSync } from '../signal_wasm.js';
import * as Sig from '../signal_wasm.js';
import { generateSecretKey, getPublicKey, finalizeEvent, verifyEvent } from '../tools/e2ee-prototype/node_modules/nostr-tools/lib/esm/index.js';
import { webcrypto } from 'node:crypto';

initSync({ module: readFileSync(new URL('../signal_wasm_bg.wasm', import.meta.url)) });

/* No default group (phase 1): boot lands on Home with no room
   bound, so members explicitly join/open this real shared group —
   the room every check below was written against when it was the
   boot default. Assertions are unchanged. */
const TOPIC = 'gc-testroom01';
let pass = 0, fail = 0; const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS: ' + name); }
  else { fail++; failures.push(name); console.log('FAIL: ' + name + (extra ? ' — ' + extra : '')); }
}
// A check that fails (instead of aborting the file) when the code
// under test throws — so the pre-fix control run reports one clean
// failure per check, not a crashed file.
async function tcheck(name, fn) {
  let ok = false, extra = '';
  try { ok = !!(await fn()); } catch (e) { extra = 'threw: ' + (e && e.message); }
  check(name, ok, extra);
}

// ---------------------------------------------------------------- fake relay
// Every Nostr event any member publishes lands here, in publish
// order (oldest first). A backfill delivers newest-first, the way
// real relays answer a REQ.
const relay = { events: [] };
function tagOf(ev, t) { const f = (ev.tags || []).find((x) => x && x[0] === t); return f ? f[1] : null; }
function evChan(ev) { return tagOf(ev, 'c'); }
function evRoom(ev) { return tagOf(ev, 'g'); }
function evObj(ev) { try { return JSON.parse(ev.content || ''); } catch (e) { return null; } }

// One member: an app instance with real crypto, a Nostr key, and
// stubbed transports. Unlike test-e2ee's makeMember, the Nostr leg
// is NOT stubbed out: the app's real nostrPublish runs and its
// events land in the fake relay (via the stubbed
// nostrPublishEventToRelays), so backfill is the real published
// traffic. MQTT publishes are recorded in `out` and delivered only
// when a test explicitly routes them — an "offline" peer simply
// receives nothing.
/* First-chat setup (9 Dec 2026): a fresh member has no name and
   cannot send until they pick one — so the harness seeds a name
   here, making every test member an "existing member". The setup
   sheet itself is covered by test-login. */
let memberN = 0;
function makeMember(opts = {}) {
  memberN++;
  const seeds = { ...(opts.seedLocalStorage || {}) };
  if (!seeds.gc_display_name) seeds.gc_display_name = 'DmUser-' + memberN;
  const app = loadApp({ withWindowEvents: true, ...opts, seedLocalStorage: seeds });
  const ctx = app.ctx;
  ctx.crypto.subtle = webcrypto.subtle;
  ctx.E2EE_WASM = Sig;
  const realm = (ev) => JSON.parse(JSON.stringify(ev));
  ctx.NostrTools = {
    generateSecretKey, getPublicKey,
    finalizeEvent: (ev, sk) => finalizeEvent(realm(ev), sk),
    verifyEvent: (ev) => verifyEvent(realm(ev)),
  };
  const sk = generateSecretKey();
  ctx.nostrSk = sk;
  ctx.nostrPool = {};   // Nostr legs run; publishes land in the fake relay
  ctx.client = { connected: true };
  const out = [];
  ctx.publish = (topic, obj) => { out.push({ via: 'mqtt', topic, obj }); return true; };
  ctx.nostrPublishEventToRelays = (ev, relays) => { relay.events.push(ev); out.push({ via: 'nostr-ev', ev }); return Promise.resolve([true]); };
  ctx.switchGroup(TOPIC);   /* join/open the shared group (no boot default any more) */
  return { app, ctx, out, sk, pub: getPublicKey(sk) };
}
async function bootMember(m) {
  const ok = await m.ctx.E2EE.boot();
  await m.app.flush();
  return ok;
}
// A member booted from another member's whole localStorage — a
// simulated reload. Mirrors test-e2ee's e12/e22 seeding, plus the
// relay-capturing stubs so the reloaded instance publishes into the
// same fake relay.
function makeReloadedMember(seeds, sk) {
  const app = loadApp({ withWindowEvents: true, seedLocalStorage: seeds });
  const ctx = app.ctx;
  ctx.crypto.subtle = webcrypto.subtle;
  ctx.E2EE_WASM = Sig;
  const realm = (ev) => JSON.parse(JSON.stringify(ev));
  ctx.NostrTools = {
    generateSecretKey, getPublicKey,
    finalizeEvent: (ev, sk2) => finalizeEvent(realm(ev), sk2),
    verifyEvent: (ev) => verifyEvent(realm(ev)),
  };
  ctx.nostrSk = sk;
  ctx.nostrPool = {};
  ctx.client = { connected: true };
  const out = [];
  ctx.publish = (topic, obj) => { out.push({ via: 'mqtt', topic, obj }); return true; };
  ctx.nostrPublishEventToRelays = (ev, relays) => { relay.events.push(ev); out.push({ via: 'nostr-ev', ev }); return Promise.resolve([true]); };
  ctx.switchGroup(TOPIC);   /* the reload re-opens the shared group (boot itself lands on Home) */
  return { app, ctx, out, sk, pub: getPublicKey(sk) };
}
// Take (and remove) only the MQTT items matching `topic`; the rest stay queued.
function takeOut(m, topic) {
  const got = [], kept = [];
  for (const it of m.out.splice(0)) { if (!topic || it.topic === topic) got.push(it); else kept.push(it); }
  m.out.push(...kept);
  return got;
}
function takeKeydists(m) {
  const got = [], kept = [];
  for (const it of m.out.splice(0)) { if (it.topic && it.topic.endsWith('/keydist')) got.push(it); else kept.push(it); }
  m.out.push(...kept);
  return got;
}
function dmIdOf(a, b) { return a.ctx.dmRoomId(a.pub, b.pub); }
// Stored history for a room, as read from localStorage.
function roomHist(m, roomId) {
  const key = 'gc_msgs_v1:' + roomId;   /* every real room suffixes; the un-suffixed keys were the removed default group's */
  try { const a = JSON.parse(m.app.ls(key) || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; }
}
function decryptedCopies(arr, id, text) {
  return arr.filter((x) => x && x.id === id && x.text === text && x._e2ee === true && !x._undecryptable);
}
// Deliver relay events to a member. `pred` selects the events
// (room, author, channel…); the list is snapshotted first, so
// publishes caused by the delivery itself are not swept in.
// ORDER: per channel, newest-first — messages, then keydist, then
// keybundle, then everything else. A relay answers a re-subscribe
// burst newest-first, and the order ACROSS channels is not
// guaranteed: the keydist (newer) routinely arrives before the
// bundle (older). The pre-fix client dropped a keydist whose
// bundle had not arrived yet, so the burst order above is the one
// the fix must survive — delivering a global newest-first list
// would let a second, newer bundle copy (the app re-publishes its
// bundle on bundle ingress) land first and mask the hole.
const CHAN_RANK = { messages: 0, keydist: 1, keybundle: 2 };
async function backfill(m, pred) {
  const evs = relay.events.filter(pred);
  const ranked = evs.map((ev, i) => ({ ev, i }))
    .sort((a, b) => {
      const ra = CHAN_RANK[evChan(a.ev)] ?? 3, rb = CHAN_RANK[evChan(b.ev)] ?? 3;
      if (ra !== rb) return ra - rb;
      return b.i - a.i; // newest-first within a channel
    })
    .map((x) => x.ev);
  for (const ev of ranked) { await m.ctx.handleNostrEvent(ev); await m.app.flush(); }
  await m.app.flush();
  m.app.tick(100); await m.app.flush();
  m.app.tick(100); await m.app.flush();
}
async function backfillRoom(m, roomId) { await backfill(m, (ev) => evRoom(ev) === roomId); }
// Let async drains/retries settle: several flush rounds + small ticks.
async function settle(m) {
  for (let i = 0; i < 3; i++) { await m.app.flush(); m.app.tick(50); }
  await m.app.flush();
}
// Send one DM text from a member sitting in the DM room; returns
// the sent message's id.
async function sendDm(m, text) {
  m.ctx.sendMessage({ type: 'text', text });
  m.app.tick(1100); await m.app.flush();
  const echo = m.ctx.messages.find((x) => x && x.text === text);
  if (!echo) throw new Error('send produced no local echo for: ' + text);
  return echo.id;
}
// The exact bundle event a member published (MQTT copy carries the
// same signed event as the relay copy).
function bundleEventOf(m) {
  const ev = takeOut(m, TOPIC + '/keybundle')[0] || m.out.find((it) => it.topic && it.topic.endsWith('/keybundle'));
  return ev ? ev.obj : null;
}

// --- shared setup: Alice learns Bob's bundle while sitting in the
// DM room (foreground DM-peer branch: distributes her current
// sender key to Bob, re-publishes her bundle on the DM room's tag
// — so the relay holds a DM-tagged bundle, keydist and envelope).
// Bob receives NOTHING yet: he is offline.
async function dmSetupOffline(alice, bob) {
  alice.ctx.e2eeOn = true; bob.ctx.e2eeOn = true;
  const dmId = dmIdOf(alice, bob);
  alice.ctx.switchDM(bob.pub);
  await alice.app.flush();
  const bobBundleEv = bundleEventOf(bob);
  if (!bobBundleEv) throw new Error('Bob published no bundle at boot');
  await alice.ctx.E2EE.ingressKeyBundle(bobBundleEv, 'mqtt');
  await alice.app.flush();
  return dmId;
}
// Give Bob Alice's key material directly (he is online for this
// step): bundle first, then the key distribution.
async function giveBobAliceKeys(alice, bob) {
  const aliceBundleEv = bundleEventOf(alice);
  if (!aliceBundleEv) throw new Error('Alice published no bundle');
  await bob.ctx.E2EE.ingressKeyBundle(aliceBundleEv, 'mqtt');
  await bob.app.flush();
  const kds = takeKeydists(alice);
  for (const k of kds) { if (k.obj && k.obj.to === bob.pub) await bob.ctx.E2EE.ingressKeyDist(k.obj, 'mqtt'); }
  await bob.app.flush();
}

// ===================================================================
// (f) Stream 1 regressions, unit-level
// ===================================================================

// --- (f1) a keydist arriving before its bundle is queued and drains
{
  const alice = makeMember();
  const bob = makeMember();
  await tcheck('dmo1a a keydist arriving before its bundle is queued, drains on bundle arrival, and the message decrypts', async () => {
    if ((await bootMember(alice)) !== true || (await bootMember(bob)) !== true) return false;
    alice.ctx.e2eeOn = true; bob.ctx.e2eeOn = true;
    const dmId = dmIdOf(alice, bob);
    // Alice learns Bob's bundle, then distributes her sender key.
    const bobBundleEv = bundleEventOf(bob);
    await alice.ctx.E2EE.ingressKeyBundle(bobBundleEv, 'mqtt');
    await alice.app.flush();
    alice.app.tick(6000); await alice.app.flush(); // join rotation (group context) settles
    const kd = takeKeydists(alice).find((k) => k.obj && k.obj.to === bob.pub);
    if (!kd) return false;
    // Bob has NO bundle from Alice yet: the keydist arrives first.
    const r = await bob.ctx.E2EE.ingressKeyDistBackground(kd.obj, dmId);
    if (r !== 'queued' && r !== 'no-bundle') return false;
    if (typeof bob.ctx.E2EE._debug.pendingKeyDist === 'function' && bob.ctx.E2EE._debug.pendingKeyDist() !== 1) return false;
    // The bundle lands (real router, background branch) — the drain
    // must import the queued keydist.
    const aliceBundleEv = bundleEventOf(alice);
    const relayBundle = relay.events.find((ev) => evChan(ev) === 'keybundle' && ev.pubkey === alice.pub);
    await bob.ctx.handleNostrEvent(relayBundle || aliceBundleEv);
    await settle(bob);
    if (typeof bob.ctx.E2EE._debug.pendingKeyDist === 'function' && bob.ctx.E2EE._debug.pendingKeyDist() !== 0) return false;
    // A message encrypted under that distribution now decrypts.
    const env = await alice.ctx.E2EE.encryptObject({ v: 1, type: 'text', text: 'queued keydist heals me', id: 'm_dmo1a', fromId: alice.ctx.myId, name: alice.ctx.myName, ts: alice.ctx.Date.now() });
    if (!env) return false;
    const ev = finalizeEvent({ kind: 1, created_at: Math.floor(bob.ctx.Date.now() / 1000), tags: [['g', dmId], ['c', 'messages']], content: JSON.stringify(env) }, alice.sk);
    await bob.ctx.handleNostrEvent(ev);
    await settle(bob);
    return decryptedCopies(roomHist(bob, dmId), 'm_dmo1a', 'queued keydist heals me').length === 1;
  });
}

// --- (f2) seenBundleKeys persisted: a sender reload does not burn
// the previous-key grace
{
  const alice = makeMember();
  const bob = makeMember();
  await tcheck('dmo1b seenBundleKeys is persisted to localStorage when a bundle is learned', async () => {
    if ((await bootMember(alice)) !== true || (await bootMember(bob)) !== true) return false;
    const bobBundleEv = bundleEventOf(bob);
    await alice.ctx.E2EE.ingressKeyBundle(bobBundleEv, 'mqtt');
    await alice.app.flush();
    const stored = JSON.parse(alice.app.ls('gc_e2ee_seen_bundles_v1') || 'null');
    return !!stored && typeof stored === 'object' && typeof stored[bob.pub] === 'string' && stored[bob.pub].length > 10;
  });
  await tcheck('dmo1c after a reload, a known member’s bundle re-arriving causes NO join rotation (grace survives)', async () => {
    // Reload Alice from her whole localStorage (identity, E2EE
    // store, DM registry, seen bundles).
    const seeds = alice.app.lsDump();
    const reloaded = makeReloadedMember(seeds, alice.sk);
    reloaded.ctx.e2eeOn = true;
    if ((await bootMember(reloaded)) !== true) return false;
    const distAfterBoot = reloaded.ctx.E2EE._debug.distId();
    if (!distAfterBoot) return false;
    // Bob's bundle arrives again via backfill, as after a real reload.
    const bobBundleEv = relay.events.find((ev) => evChan(ev) === 'keybundle' && ev.pubkey === bob.pub);
    reloaded.ctx.switchGroup(TOPIC);
    await reloaded.app.flush();
    await reloaded.ctx.handleNostrEvent(bobBundleEv);
    await reloaded.app.flush();
    reloaded.app.tick(6000); await reloaded.app.flush(); // past the 5s join-rotation debounce
    return reloaded.ctx.E2EE._debug.distId() === distAfterBoot;
  });
}

// --- (f3) per-DM backfill filters for the first 10 DMs
{
  const alice = makeMember();
  await tcheck('dmo1d each background DM gets its OWN messages + keydist backfill filters (limit 100)', async () => {
    if ((await bootMember(alice)) !== true) return false;
    alice.ctx.e2eeOn = true;
    const p1 = getPublicKey(generateSecretKey());
    const p2 = getPublicKey(generateSecretKey());
    alice.ctx.ensureDM(p1);
    alice.ctx.ensureDM(p2);
    alice.ctx.switchGroup(TOPIC);
    await alice.app.flush();
    const dm1 = alice.ctx.dmRoomId(alice.pub, p1);
    const dm2 = alice.ctx.dmRoomId(alice.pub, p2);
    const fs = alice.ctx.nostrFilters();
    const has = (room, chan) => fs.some((f) => f['#g'] && f['#g'].length === 1 && f['#g'][0] === room && (f['#c'] || [])[0] === chan && f.limit === 100);
    return has(dm1, 'messages') && has(dm1, 'keydist') && has(dm2, 'messages') && has(dm2, 'keydist');
  });
  await tcheck('dmo1e with 12 DMs, exactly the first 10 get dedicated filters and the rest share', async () => {
    const pubs = [];
    for (let i = 0; i < 10; i++) pubs.push(getPublicKey(generateSecretKey()));
    pubs.forEach((p) => alice.ctx.ensureDM(p));
    alice.ctx.switchGroup(TOPIC);
    await alice.app.flush();
    const fs = alice.ctx.nostrFilters();
    const dedicated = fs.filter((f) => f['#g'] && f['#g'].length === 1 && alice.ctx.isDM(f['#g'][0]) && (f['#c'] || [])[0] === 'messages' && f.limit === 100);
    const allDmRooms = pubs.map((p) => alice.ctx.dmRoomId(alice.pub, p));
    const dedicatedRooms = dedicated.map((f) => f['#g'][0]);
    const rest = allDmRooms.filter((r) => !dedicatedRooms.includes(r));
    const sharedCoversRest = rest.length > 0 && fs.some((f) => f['#g'] && f['#g'].length > 1 && rest.every((r) => f['#g'].includes(r)) && (f['#c'] || [])[0] === 'messages');
    return dedicated.length === 10 && rest.length === 2 && sharedCoversRest;
  });
}

// --- (f4) health check re-subscribes a dead socket
{
  const alice = makeMember();
  await tcheck('dmo1f the health check drops and re-subscribes a relay whose socket is dead, and leaves a healthy one alone', async () => {
    if ((await bootMember(alice)) !== true) return false;
    const relays = alice.ctx.NOSTR_RELAYS;
    if (!Array.isArray(relays) || relays.length < 2) return false;
    const pool = {
      subs: [], status: new Map(),
      subscribeMany(urls, filters, handlers) { this.subs.push({ urls, filters, handlers }); return { unsub() {} }; },
      listConnectionStatus() { return this.status; },
    };
    relays.forEach((u) => pool.status.set(u, true));
    pool.status.set(relays[0], false); // socket dead, onclose never fired
    alice.ctx.nostrPool = pool;
    const unsubbed = [];
    alice.ctx.nostrSubs[relays[0]] = { unsub() { unsubbed.push(relays[0]); } };
    alice.ctx.nostrSubs[relays[1]] = { unsub() { unsubbed.push(relays[1]); } };
    const before = pool.subs.length;
    alice.ctx.nostrHealthCheck();
    await alice.app.flush();
    const resubbedDead = pool.subs.slice(before).some((s) => s.urls && s.urls[0] === relays[0]);
    const resubbedHealthy = pool.subs.slice(before).some((s) => s.urls && s.urls[0] === relays[1]);
    return resubbedDead && !resubbedHealthy && unsubbed.includes(relays[0]) && !unsubbed.includes(relays[1]);
  });
}

// --- (f5) dm-pending backstop: stale peer → mark on send → re-send on re-entry
// NOTE: after a group→DM switch, onRoomSwitch has wiped the member
// map, so the peer only becomes "known" again when their bundle
// re-arrives (backfill on open, or a background arrival while the
// sender sits in the group). The resend fires on that arrival —
// either the bundle landing while the DM is open (foreground
// ingressKeyBundle's DM-peer branch) or the entry block when the
// bundle is already known at entry. Both paths are exercised here.
{
  const alice = makeMember();
  const bob = makeMember();
  let dmId, mid, mid2;
  await tcheck('dmo1g a DM sent when the peer has not been heard from in 3 min is marked dm-pending', async () => {
    if ((await bootMember(alice)) !== true || (await bootMember(bob)) !== true) return false;
    dmId = await dmSetupOffline(alice, bob);
    await giveBobAliceKeys(alice, bob);
    alice.app.tick(4 * 60 * 1000); // Bob not heard from in 4 min (> 3 min stale)
    await alice.app.flush();
    mid = await sendDm(alice, 'stale-peer backstop, please arrive');
    await alice.app.flush();
    return alice.ctx.dmPendingIds(dmId).includes(mid);
  });
  await tcheck('dmo1h re-entering the DM, then the peer’s bundle arriving, re-sends the pending message (same id)', async () => {
    const countCopies = () => relay.events.filter((ev) => evChan(ev) === 'messages' && ev.pubkey === alice.pub && evObj(ev) && evObj(ev).id === mid).length;
    if (countCopies() !== 1) return false;
    alice.ctx.switchGroup(TOPIC);
    await alice.app.flush();
    alice.ctx.switchDM(bob.pub);
    await alice.app.flush();
    // The peer becomes known again: their bundle arrives while the
    // DM is open (backfill on open, in the real flow) — the DM-peer
    // branch distributes the current key and re-sends pending.
    const bobBundleEv = relay.events.find((ev) => evChan(ev) === 'keybundle' && ev.pubkey === bob.pub);
    await alice.ctx.E2EE.ingressKeyBundle(bobBundleEv, 'mqtt');
    await alice.app.flush();
    await settle(alice);
    return countCopies() === 2 && !alice.ctx.dmPendingIds(dmId).includes(mid);
  });
  await tcheck('dmo1i the re-sent copy alone delivers the message, exactly once — even delivered twice', async () => {
    // Bob never got the original (lost leg); only the re-sent copy reaches him.
    const copies = relay.events.filter((ev) => evChan(ev) === 'messages' && ev.pubkey === alice.pub && evObj(ev) && evObj(ev).id === mid);
    if (copies.length !== 2) return false;
    const resent = copies[copies.length - 1];
    await bob.ctx.handleNostrEvent(resent);
    await settle(bob);
    await bob.ctx.handleNostrEvent(resent); // second leg delivers it again
    await settle(bob);
    return decryptedCopies(roomHist(bob, dmId), mid, 'stale-peer backstop, please arrive').length === 1;
  });
  await tcheck('dmo1j bundle known at entry (arrived in the background while in the group) → re-entry alone re-sends', async () => {
    // A second pending message, then the peer's bundle arrives
    // while Alice sits in the group — on the DM room's tag, so it
    // takes the background branch (recorded, no rotation).
    alice.app.tick(4 * 60 * 1000);
    await alice.app.flush();
    mid2 = await sendDm(alice, 'second backstop, entry-time resend');
    await alice.app.flush();
    if (!alice.ctx.dmPendingIds(dmId).includes(mid2)) return false;
    alice.ctx.switchGroup(TOPIC);
    await alice.app.flush();
    const bobBundleObj = evObj(relay.events.find((ev) => evChan(ev) === 'keybundle' && ev.pubkey === bob.pub));
    const dmTagged = finalizeEvent({ kind: 1, created_at: Math.floor(alice.ctx.Date.now() / 1000), tags: [['g', dmId], ['c', 'keybundle']], content: JSON.stringify(bobBundleObj) }, bob.sk);
    await alice.ctx.handleNostrEvent(dmTagged);
    await alice.app.flush();
    if (!alice.ctx.E2EE.members()[bob.pub]) return false;
    const countCopies = () => relay.events.filter((ev) => evChan(ev) === 'messages' && ev.pubkey === alice.pub && evObj(ev) && evObj(ev).id === mid2).length;
    if (countCopies() !== 1) return false;
    alice.ctx.switchDM(bob.pub); // entry block fires: peer already known
    await alice.app.flush();
    await settle(alice);
    if (countCopies() !== 2 || alice.ctx.dmPendingIds(dmId).includes(mid2)) return false;
    // And the re-sent copy decrypts at the recipient, exactly once.
    const copies = relay.events.filter((ev) => evChan(ev) === 'messages' && ev.pubkey === alice.pub && evObj(ev) && evObj(ev).id === mid2);
    await bob.ctx.handleNostrEvent(copies[copies.length - 1]);
    await settle(bob);
    return decryptedCopies(roomHist(bob, dmId), mid2, 'second backstop, entry-time resend').length === 1;
  });
  await tcheck('dmo1k a re-sent dm-pending message flips the tick to confirmed (double tick) once the re-send is acknowledged', async () => {
    // Third pending message — this time the transports are DOWN at
    // send time, so the original send never confirms: the bubble
    // stays on a single tick (parked in the outbox, no failure).
    // Without the tick fix the re-send below dropped the pending id
    // but never flipped the tick, so the sender kept seeing a
    // single tick (or a stale "Try again") forever even though the
    // peer received the message.
    // NOTE: the transports stay down across the re-entry, so the
    // entry re-send also fails and only the 30s dm-pending timer
    // re-send (after the transports return) can confirm it — that
    // is the path under test. Restoring the transports before the
    // room switch would let the switch's flushOutbox send it via
    // dlvSend instead, which already flips the tick.
    alice.app.tick(4 * 60 * 1000);
    await alice.app.flush();
    alice.ctx.client.connected = false;
    alice.ctx.nostrPool = null;
    const mid3 = await sendDm(alice, 'third backstop, tick must flip');
    await alice.app.flush();
    await settle(alice);
    const echo3 = alice.ctx.messages.find((x) => x && x.id === mid3);
    if (!echo3 || echo3.pending !== true) return false; // still single-tick before the re-send
    if (!alice.ctx.dmPendingIds(dmId).includes(mid3)) return false;
    alice.ctx.switchGroup(TOPIC);
    await alice.app.flush();
    alice.ctx.switchDM(bob.pub); // entry re-send cannot fire yet: the
    await alice.app.flush();     // room change cleared the member set
    await settle(alice);
    if (alice.ctx.dmPendingIds(dmId).includes(mid3) !== true) return false; // nothing re-sent yet
    // Bob's bundle arrives the way backfill-on-open would deliver
    // it — the DM-peer branch attempts the re-send, which fails
    // while the transports are still down, so the backstop stays.
    const bobBundleEv = relay.events.find((ev) => evChan(ev) === 'keybundle' && ev.pubkey === bob.pub);
    await alice.ctx.E2EE.ingressKeyBundle(bobBundleEv, 'mqtt');
    await alice.app.flush();
    await settle(alice);
    if (alice.ctx.dmPendingIds(dmId).includes(mid3) !== true) return false; // failed re-send keeps the backstop
    // Transports return; the 30s dm-pending timer re-sends (bundle known).
    alice.ctx.client.connected = true;
    alice.ctx.nostrPool = {};
    alice.app.tick(31000);
    await alice.app.flush();
    await settle(alice);
    const echo3b = alice.ctx.messages.find((x) => x && x.id === mid3);
    const copies3 = relay.events.filter((ev) => evChan(ev) === 'messages' && ev.pubkey === alice.pub && evObj(ev) && evObj(ev).id === mid3).length;
    return copies3 === 1 && !alice.ctx.dmPendingIds(dmId).includes(mid3) && echo3b && echo3b.pending === false && echo3b.sendFailed !== true;
  });
}

// ===================================================================
// (a) sender sends a DM while the recipient is offline (simulated);
// recipient comes online later; sender reloads in between.
// ===================================================================
{
  const alice = makeMember();
  const bob = makeMember();
  let dmId, mid;
  await tcheck('dmo2a offline DM arrives and decrypts after the recipient comes online (sender reloaded in between)', async () => {
    if ((await bootMember(alice)) !== true || (await bootMember(bob)) !== true) return false;
    dmId = await dmSetupOffline(alice, bob);
    mid = await sendDm(alice, 'offline DM, please arrive');
    await alice.app.flush();
    // Sender reloads: boot rotation + (on the old build) a second
    // join rotation when Bob's bundle re-arrives, burning the key
    // this message was encrypted under.
    const seeds = alice.app.lsDump();
    const reloaded = makeReloadedMember(seeds, alice.sk);
    reloaded.ctx.e2eeOn = true;
    if ((await bootMember(reloaded)) !== true) return false;
    reloaded.ctx.switchGroup(TOPIC);
    await reloaded.app.flush();
    const bobBundleEv = relay.events.find((ev) => evChan(ev) === 'keybundle' && ev.pubkey === bob.pub);
    await reloaded.ctx.handleNostrEvent(bobBundleEv);
    await reloaded.app.flush();
    reloaded.app.tick(6000); await reloaded.app.flush();
    // Recipient comes online: DM backfill, newest-first — message,
    // keydist, bundle. (The keydist arrives BEFORE the bundle.)
    await backfillRoom(bob, dmId);
    await settle(bob);
    return decryptedCopies(roomHist(bob, dmId), mid, 'offline DM, please arrive').length === 1;
  });
  await tcheck('dmo2b the offline DM shows exactly once when the recipient opens the DM', async () => {
    bob.ctx.switchDM(alice.pub);
    await bob.app.flush();
    await settle(bob);
    return decryptedCopies(bob.ctx.messages, mid, 'offline DM, please arrive').length === 1;
  });
  await tcheck('dmo2c replaying the whole backfill still leaves exactly one decrypted copy', async () => {
    // The message must ALREADY be there before the replay (it
    // arrived on the first backfill), and the replay must add
    // nothing: on the old build the first backfill strands it and
    // only the replay heals it, so `before` is 0 there.
    const before = decryptedCopies(roomHist(bob, dmId), mid, 'offline DM, please arrive').length;
    await backfillRoom(bob, dmId);
    await settle(bob);
    return before === 1 &&
      decryptedCopies(roomHist(bob, dmId), mid, 'offline DM, please arrive').length === 1 &&
      decryptedCopies(bob.ctx.messages, mid, 'offline DM, please arrive').length === 1;
  });
}

// ===================================================================
// (b) several messages sent while the recipient is offline all
// arrive in order.
// ===================================================================
{
  const alice = makeMember();
  const bob = makeMember();
  let dmId; const ids = []; const texts = ['offline one', 'offline two', 'offline three'];
  await tcheck('dmo3a three offline DMs all arrive in order when the recipient comes online', async () => {
    if ((await bootMember(alice)) !== true || (await bootMember(bob)) !== true) return false;
    dmId = await dmSetupOffline(alice, bob);
    for (const t of texts) ids.push(await sendDm(alice, t));
    await alice.app.flush();
    await backfillRoom(bob, dmId);
    await settle(bob);
    const hist = roomHist(bob, dmId);
    const got = hist.filter((x) => x && texts.includes(x.text) && x._e2ee === true && !x._undecryptable).map((x) => x.text);
    return got.length === 3 && got[0] === texts[0] && got[1] === texts[1] && got[2] === texts[2] &&
      ids.every((id) => decryptedCopies(hist, id, texts[ids.indexOf(id)]).length === 1);
  });
  await tcheck('dmo3b replaying the backfill leaves each offline DM exactly once', async () => {
    // Each message must ALREADY be there before the replay (see dmo2c).
    const histBefore = roomHist(bob, dmId);
    if (!ids.every((id, i) => decryptedCopies(histBefore, id, texts[i]).length === 1)) return false;
    await backfillRoom(bob, dmId);
    await settle(bob);
    const hist = roomHist(bob, dmId);
    return ids.every((id, i) => decryptedCopies(hist, id, texts[i]).length === 1);
  });
}

// ===================================================================
// (c) the sender goes offline after sending; the recipient still
// gets the message when they come online (stored on the relay).
// ===================================================================
{
  const alice = makeMember();
  const bob = makeMember();
  let dmId, mid;
  await tcheck('dmo4a sender-offline DM arrives and decrypts when the recipient comes online', async () => {
    if ((await bootMember(alice)) !== true || (await bootMember(bob)) !== true) return false;
    dmId = await dmSetupOffline(alice, bob);
    mid = await sendDm(alice, 'sender went offline, relay kept this');
    await alice.app.flush();
    // Alice goes offline here: nothing more is ever delivered to
    // her, so no key request can be answered — the relay-stored
    // bundle + keydist + envelope are the only heal.
    await backfillRoom(bob, dmId);
    await settle(bob);
    return decryptedCopies(roomHist(bob, dmId), mid, 'sender went offline, relay kept this').length === 1;
  });
  await tcheck('dmo4b after the retry window and opening the DM, the sender-offline message is still exactly one decrypted copy', async () => {
    for (let i = 0; i < 4; i++) { bob.app.tick(15000); await bob.app.flush(); } // past the 60s retry window
    bob.ctx.switchDM(alice.pub);
    await bob.app.flush();
    await settle(bob);
    return decryptedCopies(roomHist(bob, dmId), mid, 'sender went offline, relay kept this').length === 1 &&
      decryptedCopies(bob.ctx.messages, mid, 'sender went offline, relay kept this').length === 1;
  });
}

// ===================================================================
// (e) group behaviour unchanged: group backfill still works.
// The recipient sits in a DM while the group backfill arrives, so
// the group is a BACKGROUND room for him — the same queue/drain
// path as a DM. (The foreground group path already queued keydists
// before this fix, so a foreground-only check could not tell the
// builds apart; the background group room is where the old drop
// bit.) No key request is routed to Alice: the backfill alone must
// heal it.
// ===================================================================
{
  const alice = makeMember();
  const bob = makeMember();
  let mid;
  await tcheck('dmo6a a group message sent while the recipient is offline arrives and decrypts on backfill (recipient in a DM)', async () => {
    if ((await bootMember(alice)) !== true || (await bootMember(bob)) !== true) return false;
    alice.ctx.e2eeOn = true; bob.ctx.e2eeOn = true;
    // Alice learns Bob's bundle (group exchange) — but Bob does
    // NOT learn Alice's bundle yet: he must learn it from the
    // backfill, or the keydist-before-bundle hole cannot bite.
    const bobBundleEv = bundleEventOf(bob);
    await alice.ctx.E2EE.ingressKeyBundle(bobBundleEv, 'mqtt');
    await alice.app.flush();
    alice.app.tick(6000); await alice.app.flush(); // join rotation settles
    // Alice sends in the group while Bob receives nothing.
    mid = await sendDm(alice, 'group backfill still works');
    await alice.app.flush();
    // Bob sits in the DM with Alice, so the group is a background
    // room for him. He comes online: Alice's group traffic,
    // per-channel newest-first — message, keydist, bundle.
    bob.ctx.switchDM(alice.pub);
    await bob.app.flush();
    await backfill(bob, (ev) => evRoom(ev) === TOPIC && ev.pubkey === alice.pub);
    await settle(bob);
    return decryptedCopies(roomHist(bob, TOPIC), mid, 'group backfill still works').length === 1;
  });
  await tcheck('dmo6b after the retry window and opening the group, the group message is still exactly one decrypted copy', async () => {
    for (let i = 0; i < 4; i++) { bob.app.tick(15000); await bob.app.flush(); }
    bob.ctx.switchGroup(TOPIC);
    await bob.app.flush();
    await settle(bob);
    return decryptedCopies(bob.ctx.messages, mid, 'group backfill still works').length === 1 &&
      decryptedCopies(roomHist(bob, TOPIC), mid, 'group backfill still works').length === 1;
  });
}

// --- (f7) fresh start (9 Dec 2026): the wipe covers DMs too —
// stored DM history older than the cutoff is dropped on open, and
// a pre-cutoff arrival never lands. The shipped constant is
// neutralised to 0 in the harness (see loadApp), so the check sets
// ctx.ROOM_RESET_AT explicitly to simulate the new build's constant:
// on the OLD build resetRoomState still scopes the cutoff to the
// default group only, so a DM there keeps roomResetAt 0 and the old
// message survives — that is exactly what the control must show.
// The stored array is seeded AFTER leaving the DM so saveRoomState
// cannot clobber it.
{
  const alice = makeMember();
  const bob = makeMember();
  let dmId;
  await tcheck('wf-dm1 opening a DM after the fresh start drops pre-cutoff stored history and keeps post-cutoff messages', async () => {
    if ((await bootMember(alice)) !== true || (await bootMember(bob)) !== true) return false;
    dmId = await dmSetupOffline(alice, bob);
    const cut = alice.ctx.Date.now();
    alice.ctx.ROOM_RESET_AT = cut;   /* the new build's shipped cutoff, as the harness neutralised it */
    alice.ctx.switchGroup(TOPIC);
    await alice.app.flush();
    const old = { type: 'text', v: 1, id: 'wf-dm-old', fromId: 'peer1', name: 'PeerOne', ts: cut - 3600000, text: 'before the fresh start' };
    const nw = { type: 'text', v: 1, id: 'wf-dm-new', fromId: 'peer1', name: 'PeerOne', ts: cut + 3600000, text: 'after the fresh start' };
    alice.ctx.localStorage.setItem('gc_msgs_v1:' + dmId, JSON.stringify([old, nw]));
    alice.ctx.switchDM(bob.pub);
    await alice.app.flush();
    await settle(alice);
    const stored = roomHist(alice, dmId);
    return !alice.ctx.messages.find((m) => m.id === 'wf-dm-old') &&
      !!alice.ctx.messages.find((m) => m.id === 'wf-dm-new') &&
      !stored.find((m) => m.id === 'wf-dm-old') && !!stored.find((m) => m.id === 'wf-dm-new');
  });
  await tcheck('wf-dm2 a pre-cutoff DM arriving live is dropped, a post-cutoff one lands', async () => {
    const cut = alice.ctx.roomResetAt;
    alice.ctx.addMessage({ type: 'text', v: 1, id: 'wf-dm-live-old', fromId: 'peer1', name: 'PeerOne', ts: cut - 60000, text: 'arrives pre-cutoff' });
    alice.ctx.addMessage({ type: 'text', v: 1, id: 'wf-dm-live-new', fromId: 'peer1', name: 'PeerOne', ts: cut + 60000, text: 'arrives post-cutoff' });
    await alice.app.flush();
    return !alice.ctx.messages.find((m) => m.id === 'wf-dm-live-old') &&
      !!alice.ctx.messages.find((m) => m.id === 'wf-dm-live-new');
  });
}

console.log(`\n${pass} passed, ${fail} failed (of ${pass + fail})`);
if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log(' - ' + f)); }
process.exit(fail ? 1 : 0);

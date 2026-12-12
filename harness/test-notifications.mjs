// Notifications harness tests — Layer 1 local notifications, Layer 2
// Web Push (VAPID JWT + aes128gcm fan-out + service-worker push/click
// handlers), and Share location.
//
// Run: node test-notifications.mjs   (exit 0 = all checks pass)
import { loadApp } from './harness.mjs';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

let pass = 0, fail = 0; const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS: ' + name); }
  else { fail++; failures.push(name); console.log('FAIL: ' + name + (extra ? ' — ' + extra : '')); }
}
const b64url = (u8) => Buffer.from(u8).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlDec = (s) => new Uint8Array(Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64'));

// --- fakes ---------------------------------------------------------------
class FakeNotification {
  constructor(title, opts) { FakeNotification.instances.push({ title, opts }); }
  static requestPermission() {
    FakeNotification.requested = (FakeNotification.requested || 0) + 1;
    FakeNotification.permission = FakeNotification._next || 'granted';
    return Promise.resolve(FakeNotification.permission);
  }
}
FakeNotification.instances = [];
FakeNotification.permission = 'granted';
FakeNotification._next = 'granted';

function fakeSub(endpoint, p256dh, auth) {
  return {
    endpoint,
    options: { applicationServerKey: null },
    keys: { p256dh: p256dh || 'BP_test_p256dh', auth: auth || 'test_auth' },
    toJSON() { return { endpoint: this.endpoint, keys: this.keys }; },
  };
}

function makeApp(opts = {}) {
  /* First-chat setup (9 Dec 2026): a fresh member has no name and
     cannot send until they pick one — seed one so every test member
     is an "existing member". The setup sheet itself is covered by
     test-login. */
  const seeds = { ...(opts.seedLS || {}) };
  if (!seeds.gc_display_name) seeds.gc_display_name = 'NotifUser';
  const app = loadApp({ withWindowEvents: true, withDocumentEvents: true, seedLocalStorage: seeds });
  const ctx = app.ctx;
  ctx.crypto.subtle = webcrypto.subtle;   // the harness fake has digest only; push crypto needs the real one
  ctx.ensureGroup('gc-aaaaaaaaaa', 'Alpha'); ctx.switchGroup('gc-aaaaaaaaaa'); /* phase 1: open a real group */
  ctx.groupName = 'Alpha';
  FakeNotification.instances = [];
  FakeNotification.requested = 0;
  FakeNotification.permission = opts.permission || 'granted';
  FakeNotification._next = opts.requestResult || 'granted';
  ctx.Notification = FakeNotification;
  const swShown = [];
  const reg = {
    showNotification: (t, o) => { swShown.push({ title: t, opts: o }); return Promise.resolve(); },
    getNotifications: async () => [],
    pushManager: {
      _sub: opts.existingSub || null,
      subscribeOpts: null,
      getSubscription: async function () { return this._sub; },
      subscribe: async function (subOpts) { this.subscribeOpts = subOpts; this._sub = opts.newSub || fakeSub(); return this._sub; },
    },
  };
  const badgeCalls = [];
  ctx.navigator.setAppBadge = (n) => { badgeCalls.push({ type: 'set', n }); };
  ctx.navigator.clearAppBadge = () => { badgeCalls.push({ type: 'clear' }); };
  const swMessages = [];
  ctx.navigator.serviceWorker = {
    ready: Promise.resolve(reg),
    register: () => Promise.resolve(reg),
    controller: { postMessage: (m) => { swMessages.push(m); } },
  };
  const published = [];
  ctx.publish = (topic, obj, pubOpts) => { published.push({ topic, obj, opts: pubOpts || null }); return true; };
  ctx.nostrPublish = (chan, obj) => { published.push({ chan, obj }); return Promise.resolve(true); };
  const rawPublishes = [];
  ctx.client = null;   /* tests that need the raw MQTT client (retained clears) set this to a fake */
  const fetchCalls = [];
  let fetchStatus = opts.fetchStatus || 201;
  ctx.fetch = async (url, o) => { fetchCalls.push({ url, opts: o }); return { status: fetchStatus, ok: fetchStatus >= 200 && fetchStatus < 300 }; };
  let geoMode = opts.geoMode || 'ok';
  ctx.navigator.geolocation = {
    getCurrentPosition: (ok, err) => {
      if (geoMode === 'ok') ok({ coords: { latitude: 1.234567, longitude: 2.345678, accuracy: 12 } });
      else if (geoMode === 'denied') err({ code: 1, message: 'denied' });
      else err({ code: 2, message: 'unavailable' });
    },
  };
  return {
    app, ctx, swShown, reg, published, fetchCalls, badgeCalls, swMessages, rawPublishes,
    setFetchStatus: (s) => { fetchStatus = s; },
    setGeoMode: (m) => { geoMode = m; },
  };
}
function otherMsg(ctx, over = {}) {
  return Object.assign({ id: 'm_' + Math.random().toString(36).slice(2), type: 'text', text: 'hello', fromId: 'other1', name: 'Alice', ts: ctx.Date.now() }, over);
}
async function addOther(t, over) {
  t.ctx.addMessage(otherMsg(t.ctx, over));
  await t.app.flush();
}

// --- Layer 1: local notifications ---------------------------------------
{
  const t = makeApp();
  t.app.doc.hidden = true;
  await addOther(t, { id: 'n1a-own', fromId: t.ctx.myId, name: t.ctx.myName });
  check('n1a No notification for my own message', t.swShown.length === 0);
}
{
  const t = makeApp();
  t.app.doc.hidden = false;
  await addOther(t, { id: 'n1b-vis' });
  check('n1b No notification while looking at the chat', t.swShown.length === 0);
}
{
  const t = makeApp();
  t.app.doc.hidden = true;
  await addOther(t, { id: 'n1c-text', text: 'hello there' });
  check('n1c Notification shown while hidden, group name as title', t.swShown.length === 1 && t.swShown[0].title === 'Alpha');
  check('n1d Notification body is sender + text', t.swShown[0].opts.body === 'Alice: hello there');
  check('n1e Notification uses the group tag (collapses)', t.swShown[0].opts.tag === 'gc-group');
}
{
  const t = makeApp();
  t.app.doc.hidden = true;
  await addOther(t, { id: 'n1f-stale', ts: t.ctx.Date.now() - 130000 });
  check('n1f Stale / backfilled message never notifies', t.swShown.length === 0);
}
{
  const t = makeApp();
  t.app.doc.hidden = true;
  await addOther(t, { id: 'n1g-photo', type: 'image', text: '' });
  await addOther(t, { id: 'n1g-video', type: 'video', text: '' });
  await addOther(t, { id: 'n1g-voice', type: 'audio', text: '' });
  await addOther(t, { id: 'n1g-file', type: 'file', fileName: 'report.pdf', text: '' });
  await addOther(t, { id: 'n1g-poll', type: 'poll', question: 'Lunch?', options: ['a', 'b'] });
  await addOther(t, { id: 'n1g-sticker', type: 'sticker', stickerId: 'rocket' });
  await addOther(t, { id: 'n1g-loc', type: 'location', lat: 1.1, lng: 2.2 });
  const bodies = t.swShown.map((s) => s.opts.body);
  check('n1g Previews: Photo / Video / Voice note / File / Poll / Sticker / Location',
    bodies[0] === 'Alice: Photo' && bodies[1] === '2 new messages · Alice: Video' && bodies[2] === '3 new messages · Alice: Voice note' &&
    bodies[3] === '4 new messages · Alice: File: report.pdf' && bodies[4] === '5 new messages · Alice: Poll: Lunch?' &&
    bodies[5] === '6 new messages · Alice: Sticker' && bodies[6] === '7 new messages · Alice: Location', JSON.stringify(bodies));
}
{
  const t = makeApp();
  t.app.doc.hidden = true;
  await addOther(t, { id: 'n1h-undec', _undecryptable: true, text: 'secret text' });
  check('n1h Undecryptable message never leaks its preview', t.swShown.length === 1 && t.swShown[0].opts.body === 'Alice: New message');
}
{
  const t = makeApp();
  t.app.doc.hidden = true;
  await addOther(t, { id: 'n1i-long', text: 'x'.repeat(150) });
  check('n1i Long text is truncated in the preview', t.swShown.length === 1 && t.swShown[0].opts.body === 'Alice: ' + 'x'.repeat(120));
}
{
  const t = makeApp();
  t.app.doc.hidden = true;
  await addOther(t, { id: 'n1j-1', text: 'first' });
  await addOther(t, { id: 'n1j-2', text: 'second' });
  check('n1j Flood collapses: second body carries the count', t.swShown.length === 2 && t.swShown[1].opts.body === '2 new messages · Alice: second');
}
{
  const t = makeApp();
  t.app.doc.hidden = true;
  t.ctx.Notif.setEnabled(false);
  await addOther(t, { id: 'n1k-off' });
  check('n1k Toggle off suppresses notifications', t.swShown.length === 0);
  check('n1k2 Toggle persists per device', JSON.parse(t.app.ls('gc_notif_v1')).enabled === false);
}
{
  const t = makeApp({ permission: 'denied' });
  t.ctx.Notif.maybeShowPrompt();
  check('n1l Denied permission never re-prompts', !t.ctx.$('notifPrompt').classList.contains('show') && (FakeNotification.requested || 0) === 0);
  check('n1l2 Denied permission disables notifications', t.ctx.Notif.enabled() === false);
}
{
  const t = makeApp({ permission: 'default' });
  t.ctx.$('notifLaterBtn').click();
  check('n1m "Not now" records the dismissal', JSON.parse(t.app.ls('gc_notif_v1')).dismissedAt > 0);
  t.ctx.Notif.maybeShowPrompt();
  check('n1m2 Prompt stays quiet the rest of the day', !t.ctx.$('notifPrompt').classList.contains('show'));
  t.ctx.notifPrefs.dismissedAt = t.ctx.Date.now() - 25 * 3600 * 1000;
  t.ctx.Notif.maybeShowPrompt();
  check('n1m3 Prompt may ask again after a day', t.ctx.$('notifPrompt').classList.contains('show'));
}
{
  const t = makeApp({ permission: 'default' });
  t.ctx.$('notifAllowBtn').click();
  await t.app.flush();
  check('n1n "Allow" asks the browser once', (FakeNotification.requested || 0) === 1);
  check('n1n2 Granted permission enables notifications', FakeNotification.permission === 'granted' && t.ctx.Notif.enabled() === true);
}
{
  const t = makeApp();
  t.app.doc.hidden = true;
  await addOther(t, { id: 'n1o-1', text: 'first' });
  await addOther(t, { id: 'n1o-2', text: 'second' });
  t.app.doc.hidden = false;
  t.app.doc.dispatch('visibilitychange');
  t.app.doc.hidden = true;   /* hidden again: the next message notifies, with the count reset */
  await addOther(t, { id: 'n1o-3', text: 'third' });
  check('n1o Coming back resets the count', t.swShown.length === 3 && t.swShown[2].opts.body === 'Alice: third');
}

// --- Layer 2: Web Push ----------------------------------------------------
async function makeVapid() {
  const kp = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pubRaw = new Uint8Array(await webcrypto.subtle.exportKey('raw', kp.publicKey));
  const privJwk = await webcrypto.subtle.exportKey('jwk', kp.privateKey);
  return { kp, pub: b64url(pubRaw), priv: JSON.stringify(privJwk), pubRaw };
}
async function makeRecipient() {
  const kp = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pubRaw = new Uint8Array(await webcrypto.subtle.exportKey('raw', kp.publicKey));
  return { kp, pub: b64url(pubRaw), pubRaw };
}
// Independent RFC 8291 aes128gcm decrypt (written from the spec here,
// not using the app's encryptor) — validates the app's output.
async function decryptPush(body, recipientPriv, recipientPubRaw) {
  const b = new Uint8Array(body);
  const salt = b.slice(0, 16);
  const rs = (b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19];
  const keyIdLen = b[20];
  const senderPubRaw = b.slice(21, 21 + keyIdLen);
  const ct = b.slice(21 + keyIdLen);
  const senderPub = await webcrypto.subtle.importKey('raw', senderPubRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await webcrypto.subtle.deriveBits({ name: 'ECDH', public: senderPub }, recipientPriv, 256);
  const prk = await webcrypto.subtle.importKey('raw', shared, { name: 'HKDF' }, false, ['deriveBits']);
  const info = new Uint8Array(14 + 65 + 65);
  info.set(new TextEncoder().encode('WebPush: info'), 0); info[13] = 0;
  info.set(recipientPubRaw, 14); info.set(senderPubRaw, 79);
  const cek = await webcrypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, prk, 128);
  const nonce = await webcrypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode('Content-Encoding: nonce\0') }, prk, 96);
  const key = await webcrypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['decrypt']);
  const pt = await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, ct);
  return { rs, pt: new TextDecoder().decode(pt) };
}
{
  const t = makeApp();
  const v = await makeVapid();
  t.ctx.vapid.pub = v.pub; t.ctx.vapid.priv = v.priv; t.ctx.vapid.ts = t.ctx.Date.now();
  const auth = await t.ctx.Push.vapidAuth('https://fcm.googleapis.com/fcm/send/abc123');
  check('n2a VAPID auth header is well formed', typeof auth === 'string' && auth.startsWith('vapid t=') && auth.includes(', k=' + v.pub));
  const jwt = auth.slice('vapid t='.length, auth.indexOf(', k='));
  const [hB64, pB64, sB64] = jwt.split('.');
  const claims = JSON.parse(Buffer.from(pB64.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  const appNow = Math.floor(t.ctx.Date.now() / 1000);   /* the app runs on the harness fake clock here */
  check('n2b VAPID JWT claims: aud is the push origin, exp ~12h', claims.aud === 'https://fcm.googleapis.com' && claims.exp > appNow && claims.exp <= appNow + 12 * 3600 + 60);
  const pubJwk = JSON.parse(v.priv);
  const verifyKey = await webcrypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: pubJwk.x, y: pubJwk.y }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const sigOk = await webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, verifyKey, b64urlDec(sB64), new TextEncoder().encode(hB64 + '.' + pB64));
  check('n2c VAPID JWT signature verifies with the group public key', sigOk === true);
  check('n2d Non-https endpoint yields no VAPID auth', (await t.ctx.Push.vapidAuth('http://x/')) === null);
}
{
  const t = makeApp();
  const r = await makeRecipient();
  const body = await t.ctx.Push.encryptPayload(r.pub, { g: 'gc-aaaaaaaaaa', t: 'Alpha', from: 'Alice', preview: 'hello' });
  check('n2e Encrypted body layout: salt + 4096 record size + 65-byte key id', body.length > 86 && body[16] === 0 && body[17] === 0 && body[18] === 0x10 && body[19] === 0 && body[20] === 65);
  const dec = await decryptPush(body, r.kp.privateKey, r.pubRaw);
  check('n2f Payload decrypts (independent RFC 8291 decrypt) to the sent preview', dec.rs === 4096 && JSON.parse(dec.pt).preview === 'hello' && JSON.parse(dec.pt).g === 'gc-aaaaaaaaaa');
}
{
  const t = makeApp();
  const v = await makeVapid();
  t.ctx.vapid.pub = v.pub; t.ctx.vapid.priv = v.priv; t.ctx.vapid.ts = t.ctx.Date.now();
  const rB = await makeRecipient();
  const rC = await makeRecipient();
  t.ctx.Push.ingressSub({ v: 1, id: 'devB', sub: { endpoint: 'https://push.example.com/epB', keys: { p256dh: rB.pub, auth: 'authB' } }, vk: v.pub, ts: t.ctx.Date.now() });
  t.ctx.Push.ingressSub({ v: 1, id: 'devC', sub: { endpoint: 'https://push.example.com/epC', keys: { p256dh: rC.pub, auth: 'authC' } }, vk: v.pub, ts: t.ctx.Date.now() });
  t.ctx.Push.ingressSub({ v: 1, id: t.ctx.myId, sub: { endpoint: 'https://push.example.com/epMe', keys: { p256dh: rB.pub, auth: 'authMe' } }, vk: v.pub, ts: t.ctx.Date.now() });
  await t.ctx.Push.fanout({ type: 'text', text: 'hi there', name: 'Alice' });
  await t.app.flush();
  check('n2g Fan-out posts once per known subscription, never to self', t.fetchCalls.length === 2);
  const c0 = t.fetchCalls[0];
  check('n2h Fan-out POST has VAPID auth + aes128gcm + TTL headers',
    c0.opts.method === 'POST' && c0.opts.headers['Content-Encoding'] === 'aes128gcm' &&
    c0.opts.headers.TTL === '86400' && c0.opts.headers.Authorization.startsWith('vapid t='));
  const decB = await decryptPush(c0.opts.body, rB.kp.privateKey, rB.pubRaw);
  check('n2i Fan-out payload decrypts to the sender + preview', JSON.parse(decB.pt).from === 'Alice' && JSON.parse(decB.pt).preview === 'hi there');
  t.setFetchStatus(410);
  t.ctx.fetch = async (url, o) => { t.fetchCalls.push({ url, opts: o }); const gone = String(url).includes('epB'); return { status: gone ? 410 : 201, ok: !gone }; };
  await t.ctx.Push.fanout({ type: 'text', text: 'again', name: 'Alice' });
  await t.app.flush();
  check('n2j Dead endpoint (410) is dropped from the known list', !t.ctx.pushSubs.devB && !!t.ctx.pushSubs.devC);
}
{
  const t = makeApp();
  const before = Object.keys(t.ctx.pushSubs).length;
  t.ctx.Push.ingressSub({ v: 1, id: 'bad1', sub: { endpoint: 'http://not-https/x', keys: { p256dh: 'x', auth: 'y' } }, ts: t.ctx.Date.now() });
  t.ctx.Push.ingressSub({ v: 1, id: 'bad2', sub: { endpoint: 'https://push.example.com/e', keys: { p256dh: 'x' } }, ts: t.ctx.Date.now() });
  t.ctx.Push.ingressSub({ v: 1, id: t.ctx.myId, sub: { endpoint: 'https://push.example.com/e', keys: { p256dh: 'x', auth: 'y' } }, ts: t.ctx.Date.now() });
  check('n2k Bad / own subscriptions are ignored', Object.keys(t.ctx.pushSubs).length === before);
}
{
  const t = makeApp({ permission: 'default' });
  const v = await makeVapid();
  const ts1 = t.ctx.Date.now();
  t.ctx.applyMeta({ name: 'X', logo: '', ts: ts1, vapidPub: v.pub, vapidPriv: v.priv, vapidTs: ts1 }, ts1);
  check('n2l Group meta VAPID keys are adopted', t.ctx.vapid.pub === v.pub && t.ctx.vapid.priv === v.priv);
  const v2 = await makeVapid();
  t.ctx.applyMeta({ name: 'X', logo: '', ts: ts1 - 1000, vapidPub: v2.pub, vapidPriv: v2.priv, vapidTs: ts1 - 1000 }, ts1 - 1000);
  check('n2l2 An older VAPID key never overwrites a newer one', t.ctx.vapid.pub === v.pub);
  t.ctx.applyMeta({ name: 'X', logo: '', ts: ts1 + 1000, vapidPub: v2.pub, vapidPriv: v2.priv, vapidTs: ts1 + 1000 }, ts1 + 1000);
  check('n2l3 A newer VAPID key wins (generation race converges)', t.ctx.vapid.pub === v2.pub);
}
{
  const t = makeApp();
  t.ctx.lastMetaTs = t.ctx.Date.now();
  const tooSoon = await t.ctx.Push.ensureVapid();
  check('n2m0 No mint inside the 30 s grace period (a slow joiner must not rotate the group key)', tooSoon === false && !t.ctx.vapid.pub);
  t.app.tick(31000);   /* the grace period passes with no key in sight: this room has none */
  const ok = await t.ctx.Push.ensureVapid();
  check('n2m VAPID keypair is generated when the group has none', ok === true && typeof t.ctx.vapid.pub === 'string' && t.ctx.vapid.pub.length > 50 && t.ctx.vapid.priv.includes('"d":'));
  check('n2m2 Generated keys are published in the group meta', t.published.some((p) => p.topic === 'gc-aaaaaaaaaa/meta' && p.obj.vapidPub === t.ctx.vapid.pub));
}

// --- Service worker: push + notificationclick ---------------------------
/* Minimal Response for the SW Cache API stub (the real SW has one;
   the SW code guards on it when persisting the room list). */
class FakeSWResponse {
  constructor(body) { this._body = String(body == null ? '' : body); }
  async json() { return JSON.parse(this._body); }
  async text() { return this._body; }
}
/* A2 (2 Dec 2026): the SW persists the room list in the Cache API
   so it survives a worker restart. This shared store lets two
   makeSW instances stand in for "the worker before/after a
   restart" — sw1 writes the rooms, sw2 reads them back with no
   gc-rooms message of its own. */
const sharedCacheStore = new Map();
function sharedCaches() {
  return {
    open: async (name) => {
      if (!sharedCacheStore.has(name)) sharedCacheStore.set(name, new Map());
      const store = sharedCacheStore.get(name);
      return {
        addAll: async () => {},
        put: async (req, res) => { store.set(String(req), res); },
        match: async (req) => store.get(String(req)) || null,
      };
    },
    keys: async () => [...sharedCacheStore.keys()],
    delete: async (name) => sharedCacheStore.delete(name),
  };
}
function makeSW(opts = {}) {
  const listeners = {};
  const shown = [];
  const badgeCalls = [];
  const clients = {
    _list: [],
    _opened: null,
    _focused: null,
    matchAll: async () => clients._list,
    openWindow: async (u) => { clients._opened = u; return {}; },
  };
  const self = {
    location: { origin: 'https://x-group.is-a.dev' },
    registration: { showNotification: (t, o) => { shown.push({ title: t, opts: o }); return Promise.resolve(); } },
    clients,
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
  };
  const ctxObj = { self, Response: FakeSWResponse, caches: opts.sharedCache ? sharedCaches() : { open: async () => ({ addAll: async () => {}, put: async () => {}, match: async () => null }), keys: async () => [], delete: async () => true } };
  if (!opts.noNavigator) {
    ctxObj.navigator = {
      setAppBadge: (n) => { badgeCalls.push({ type: 'set', n }); },
      clearAppBadge: () => { badgeCalls.push({ type: 'clear' }); },
    };
  }
  const ctx = vm.createContext(ctxObj);
  vm.runInContext(readFileSync(new URL('../sw.js', import.meta.url), 'utf8'), ctx);
  return { self, listeners, shown, clients, badgeCalls };
}
/* The push handler is async now (it checks for a visible client
   first), so firing an event needs a tick before asserting. */
async function fireSW(sw, type, ev) {
  for (const fn of (sw.listeners[type] || [])) fn(ev);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}
{
  const sw = makeSW();
  await fireSW(sw, 'message', { data: { type: 'gc-rooms', rooms: ['gc-aaaaaaaaaa'] } }); /* phase 1: page posts its own rooms */
  await fireSW(sw, 'push', { data: { json: () => ({ g: 'gc-aaaaaaaaaa', t: 'Alpha', from: 'Alice', preview: 'hello' }) }, waitUntil: () => {} });
  check('n2n SW shows a notification for a valid push', sw.shown.length === 1 && sw.shown[0].title === 'Alpha' && sw.shown[0].opts.body === 'Alice: hello');
  await fireSW(sw, 'push', { data: { json: () => ({ g: 'gc-aaaaaaaaaa', t: 'Alpha', from: 'Bob', preview: 'second' }) }, waitUntil: () => {} });
  check('n2n2 SW collapses repeat pushes with a count', sw.shown.length === 2 && sw.shown[1].opts.body === '2 new messages · Bob: second');
  await fireSW(sw, 'push', { data: null, waitUntil: () => {} });
  await fireSW(sw, 'push', { data: { json: () => ({ g: 'other-group', t: 'Alpha', from: 'Mallory', preview: 'spam' }) }, waitUntil: () => {} });
  await fireSW(sw, 'push', { data: { json: () => ({ g: 'gc-aaaaaaaaaa', from: 42 }) }, waitUntil: () => {} });
  await fireSW(sw, 'push', { data: { json: () => { throw new Error('bad json'); } }, waitUntil: () => {} });
  check('n2n3 SW ignores data-less / wrong-group / malformed pushes silently', sw.shown.length === 2);
}

// --- A2: closed-app push for non-X rooms + DMs (2 Dec 2026) -------------
// The SW used to hardcode a single group and drop
// every other room's push — a DM or non-X group message sent while
// the app was fully closed produced no push and no badge. The page
// now posts its room list (gc-rooms), the SW gates on it, and the
// list persists across worker restarts in the Cache API.
{
  sharedCacheStore.clear();
  const DM_ROOM = 'dm-' + 'a'.repeat(24) + '-' + 'b'.repeat(24);
  const OTHER_GROUP = 'gc-abcdefghij';
  const pushFor = (g) => ({ data: { json: () => ({ g, t: 'Chat', from: 'Alice', preview: 'hello' }) }, waitUntil: () => {} });
  const sw = makeSW({ sharedCache: true });
  await fireSW(sw, 'message', { data: { type: 'gc-rooms', rooms: ['gc-aaaaaaaaaa', OTHER_GROUP, DM_ROOM] } });
  await fireSW(sw, 'push', pushFor(OTHER_GROUP));
  check('n5a SW shows a push for a non-X group once the page posted its rooms', sw.shown.length === 1 && sw.shown[0].opts.body === 'Alice: hello');
  await fireSW(sw, 'push', pushFor(DM_ROOM));
  check('n5a2 SW shows a push for a DM room once the page posted its rooms', sw.shown.length === 2 && sw.shown[1].opts.body === '2 new messages · Alice: hello');
  await fireSW(sw, 'push', pushFor('gc-notmyroom'));
  check('n5b SW still drops a push for a room the device is not in', sw.shown.length === 2);
}
{
  /* Phase 2: the legacy sw.js fallback is gone. A fresh worker
     never told the room list accepts NO group push — not the
     former default room, not any other group. (A first-contact DM
     addressed to this device's key is still accepted; see the DM
     checks.) */
  sharedCacheStore.clear();
  const sw = makeSW({ sharedCache: true });
  await fireSW(sw, 'push', { data: { json: () => ({ g: 'max-global-chat-v1', t: 'Alpha', from: 'Alice', preview: 'hello' }) }, waitUntil: () => {} });
  check('n5c No legacy fallback: no room list known, former default id is dropped', sw.shown.length === 0);
  await fireSW(sw, 'push', { data: { json: () => ({ g: 'gc-someother', t: 'Alpha', from: 'Bob', preview: 'nope' }) }, waitUntil: () => {} });
  check('n5c2 No legacy fallback: with no room list known, another group is also dropped', sw.shown.length === 0);
}
{
  /* Persistence across a worker restart: sw1 is told the rooms,
     sw2 is a fresh worker sharing only the Cache API — it must
     accept a DM push with NO gc-rooms message of its own. */
  sharedCacheStore.clear();
  const DM_ROOM = 'dm-' + 'a'.repeat(24) + '-' + 'b'.repeat(24);
  const sw1 = makeSW({ sharedCache: true });
  await fireSW(sw1, 'message', { data: { type: 'gc-rooms', rooms: ['gc-aaaaaaaaaa', DM_ROOM] } });
  await new Promise((r) => setImmediate(r));   /* let the async Cache API put land */
  const sw2 = makeSW({ sharedCache: true });
  await fireSW(sw2, 'push', { data: { json: () => ({ g: DM_ROOM, t: 'Chat', from: 'Alice', preview: 'hello after restart' }) }, waitUntil: () => {} });
  check('n5d A restarted worker still accepts a DM push from the persisted room list', sw2.shown.length === 1 && sw2.shown[0].opts.body === 'Alice: hello after restart');
}
{
  /* Page side: syncPushRoomsToSW posts the current room list to the
     SW controller (wired into saveGroups/saveDMs, so creating a DM
     posts), and posts nothing when the list is unchanged. */
  const t = makeApp();
  const peer = 'a'.repeat(64);
  t.ctx.ensureDM(peer);
  const dmId = t.ctx.dmRoomId(t.ctx.myNostrPub(), peer);
  await t.app.flush();
  const posted = t.swMessages.filter((m) => m && m.type === 'gc-rooms');
  check('n5e Page posts its rooms (own group + DM) to the SW on a DM change', posted.length >= 1 && posted[posted.length - 1].rooms.includes('gc-aaaaaaaaaa') && posted[posted.length - 1].rooms.includes(dmId), JSON.stringify(t.swMessages));
  const n = t.swMessages.length;
  t.ctx.syncPushRoomsToSW();
  t.ctx.syncPushRoomsToSW();
  await t.app.flush();
  check('n5e2 No duplicate post when the room list is unchanged', t.swMessages.length === n);
}
{
  const sw = makeSW();
  const fire = (type, ev) => { for (const fn of (sw.listeners[type] || [])) fn(ev); };
  let focused = false;
  sw.clients._list = [{ url: 'https://x-group.is-a.dev/', focus: async () => { focused = true; } }];
  fire('notificationclick', { notification: { close: () => {} }, waitUntil: () => {} });
  await new Promise((r) => setImmediate(r));
  check('n2o Tapping a notification focuses the open app', focused === true && sw.clients._opened === null);
  sw.clients._list = [];
  fire('notificationclick', { notification: { close: () => {} }, waitUntil: () => {} });
  await new Promise((r) => setImmediate(r));
  check('n2o2 With no open tab, tapping opens the app', sw.clients._opened === '/');
}

// --- §4: closed-app chain repair (2 Dec 2026) ----------------------------
// Live failure mode: the VAPID key lived only on primal's meta, the
// subscriptions only on nos.lol — no device saw the whole chain, so
// closed-app push never worked. These tests reproduce that split by
// construction: a member that only ever sees ONE relay (or only
// MQTT) must still end up with the VAPID key AND every other
// member's subscription, and a fan-out must reach it.
{
  const t = makeApp();
  const v = await makeVapid();
  t.ctx.vapid.pub = v.pub; t.ctx.vapid.priv = v.priv; t.ctx.vapid.ts = t.ctx.Date.now();
  t.ctx.lastMetaTs = t.ctx.Date.now();
  t.published.length = 0;
  const ok = t.ctx.republishMeta();
  const metas = t.published.filter((p) => p.topic === 'gc-aaaaaaaaaa/meta' || p.chan === 'meta');
  check('n4a republishMeta carries the VAPID key with the original ts on both transports',
    ok === true && metas.length === 2 && metas.every((m) => m.obj.vapidPub === v.pub && m.obj.ts === t.ctx.lastMetaTs),
    JSON.stringify(metas.map((m) => ({ topic: m.topic, chan: m.chan, ts: m.obj.ts, hasVapid: !!m.obj.vapidPub }))));
}
{
  const t = makeApp();
  const v = await makeVapid();
  t.ctx.vapid.pub = v.pub; t.ctx.vapid.priv = v.priv; t.ctx.vapid.ts = t.ctx.Date.now();
  t.ctx.lastMetaTs = t.ctx.Date.now();
  t.published.length = 0;
  t.ctx.onNostrRelayReady('wss://nos.lol');
  await t.app.flush();
  const metas = t.published.filter((p) => (p.topic === 'gc-aaaaaaaaaa/meta' || p.chan === 'meta') && p.obj.vapidPub === v.pub);
  check('n4b A relay coming back re-publishes the meta WITH the VAPID key (the old hand-built object dropped it)', metas.length >= 1,
    JSON.stringify(t.published.map((p) => p.topic || p.chan)));
}
{
  const t = makeApp();
  t.ctx.lastMetaTs = 0;
  const tooSoon = await t.ctx.Push.ensureVapid();
  check('n4c No mint before the room is seen (a slow joiner must not rotate the group key)', tooSoon === false && !t.ctx.vapid.pub);
  t.app.tick(31000);
  const ok = await t.ctx.Push.ensureVapid();
  check('n4c2 After the grace period with no key, minting is allowed (new room)', ok === true && !!t.ctx.vapid.pub);
}
{
  const t = makeApp();
  const v = await makeVapid();
  t.ctx.vapid.pub = v.pub; t.ctx.vapid.priv = v.priv; t.ctx.vapid.ts = t.ctx.Date.now();
  t.ctx.lastMetaTs = t.ctx.Date.now();
  t.published.length = 0;
  const ok = t.ctx.Push.ensureVapidPublished();
  check('n4d A minted-but-unpublished VAPID key is re-published in the meta', ok === true && t.published.some((p) => (p.topic === 'gc-aaaaaaaaaa/meta' || p.chan === 'meta') && p.obj.vapidPub === v.pub));
  t.published.length = 0;
  const ok2 = t.ctx.Push.ensureVapidPublished();
  check('n4d2 Once published, it is not re-published again', ok2 === true && t.published.length === 0);
}
{
  const t = makeApp({ newSub: fakeSub('https://push.example.com/ep1') });
  const v = await makeVapid();
  t.ctx.vapid.pub = v.pub; t.ctx.vapid.priv = v.priv; t.ctx.vapid.ts = t.ctx.Date.now();
  await t.ctx.Push.ensureSubscription(true);
  await t.app.flush();
  const dev = t.published.filter((p) => p.topic === 'gc-aaaaaaaaaa/pushsub/' + t.ctx.myId);
  check('n4e Subscription is published RETAINED on the per-device topic', dev.length === 1 && dev[0].opts && dev[0].opts.retain === true, JSON.stringify(t.published.map((p) => p.topic || p.chan)));
  check('n4e2 Shared pushsub topic is still published for older clients', t.published.some((p) => p.topic === 'gc-aaaaaaaaaa/pushsub'));
  check('n4e3 Nostr pushsub is published', t.published.some((p) => p.chan === 'pushsub'));
}
{
  const t = makeApp({ newSub: fakeSub('https://push.example.com/ep1') });
  const v = await makeVapid();
  t.ctx.vapid.pub = v.pub; t.ctx.vapid.priv = v.priv; t.ctx.vapid.ts = t.ctx.Date.now();
  await t.ctx.Push.ensureSubscription(true);
  await t.app.flush();
  const first = t.published.filter((p) => p.topic === 'gc-aaaaaaaaaa/pushsub/' + t.ctx.myId).length;
  t.published.length = 0;
  await t.ctx.Push.ensureSubscription(true);   /* transport-ready re-send */
  await t.app.flush();
  const second = t.published.filter((p) => p.topic === 'gc-aaaaaaaaaa/pushsub/' + t.ctx.myId).length;
  check('n4f A forced re-send re-publishes the subscription (a lost publish heals)', first === 1 && second === 1, first + '/' + second);
  t.published.length = 0;
  await t.ctx.Push.ensureSubscription(false);   /* unforced: the dedup may skip it */
  await t.app.flush();
  check('n4f2 An unforced repeat is deduped (no spam)', t.published.filter((p) => p.topic === 'gc-aaaaaaaaaa/pushsub/' + t.ctx.myId).length === 0);
}
{
  // The live split, end to end: A only ever sees primal (meta WITH
  // the key); B only ever sees nos.lol (stale meta WITHOUT the key,
  // pushsub events only there). Before the fix B could never
  // subscribe and A never learned B's subscription.
  const v = await makeVapid();
  const rB = await makeRecipient();
  const a = makeApp({ newSub: fakeSub('https://push.example.com/epA') });
  const b = makeApp({ newSub: fakeSub('https://push.example.com/epB', rB.pub, 'authB') });
  a.ctx.vapid.pub = v.pub; a.ctx.vapid.priv = v.priv; a.ctx.vapid.ts = 1000;
  a.ctx.lastMetaTs = 1000;
  b.ctx.lastMetaTs = 500;   /* stale nos.lol meta: no VAPID key */
  const subBefore = await b.ctx.Push.ensureSubscription();
  check('n4g1 Without the VAPID key, B cannot subscribe', subBefore === null);
  a.published.length = 0;
  a.ctx.republishMeta();
  const metaToB = a.published.find((p) => p.chan === 'meta' || p.topic === 'gc-aaaaaaaaaa/meta');
  if (metaToB) b.ctx.applyMeta(metaToB.obj, metaToB.obj.ts);
  check('n4g2 B adopts the VAPID key from the re-published meta', !!metaToB && b.ctx.vapid.pub === v.pub);
  b.published.length = 0;
  await b.ctx.Push.ensureSubscription(true);
  await b.app.flush();
  const subEvent = b.published.find((p) => p.topic === 'gc-aaaaaaaaaa/pushsub/' + b.ctx.myId);
  check('n4g3 B publishes its subscription on its retained per-device topic', !!subEvent);
  if (subEvent) a.ctx.Push.ingressSub(subEvent.obj);
  check('n4g4 A learns B\'s subscription from the per-device topic', !!subEvent && !!a.ctx.pushSubs[b.ctx.myId] && a.ctx.pushSubs[b.ctx.myId].endpoint === 'https://push.example.com/epB');
  await a.ctx.Push.fanout({ type: 'text', text: 'hello B', name: 'Alice' });
  await a.app.flush();
  check('n4g5 A\'s fan-out POSTs to B\'s push endpoint', !!subEvent && a.fetchCalls.some((c) => c.url === 'https://push.example.com/epB'), JSON.stringify(a.fetchCalls.map((c) => c.url)));
}
{
  const t = makeApp();
  t.ctx.Push.ingressSub({ v: 1, id: 'old1', sub: { endpoint: 'https://push.example.com/e', keys: { p256dh: 'x', auth: 'y' } }, ts: t.ctx.Date.now() - 8 * 24 * 3600 * 1000 });
  check('n4h A subscription older than a week is ignored (dead device)', !t.ctx.pushSubs.old1);
  t.ctx.Push.ingressSub({ v: 1, id: 'new1', sub: { endpoint: 'https://push.example.com/e2', keys: { p256dh: 'x', auth: 'y' } }, ts: t.ctx.Date.now() });
  check('n4h2 A fresh subscription is kept', !!t.ctx.pushSubs.new1);
}
{
  const t = makeApp();
  t.ctx.client = { connected: true, publish: (topic, payload, opts) => { t.rawPublishes.push({ topic, payload, opts }); } };
  const v = await makeVapid();
  t.ctx.vapid.pub = v.pub; t.ctx.vapid.priv = v.priv; t.ctx.vapid.ts = t.ctx.Date.now();
  const rB = await makeRecipient();
  t.ctx.Push.ingressSub({ v: 1, id: 'devB', sub: { endpoint: 'https://push.example.com/epB', keys: { p256dh: rB.pub, auth: 'authB' } }, vk: v.pub, ts: t.ctx.Date.now() });
  t.setFetchStatus(410);
  await t.ctx.Push.fanout({ type: 'text', text: 'hi', name: 'Alice' });
  await t.app.flush();
  check('n4i A 410 clears the dead endpoint\'s retained subscription', t.rawPublishes.some((p) => p.topic === 'gc-aaaaaaaaaa/pushsub/devB' && p.payload === '' && p.opts && p.opts.retain === true), JSON.stringify(t.rawPublishes));
  check('n4i2 The debug counter records the failure', t.ctx.Push._debug.fanoutFail === 1 && t.ctx.Push._debug.lastStatus === 410, JSON.stringify(t.ctx.Push._debug));
}
{
  const t = makeApp();
  const v = await makeVapid();
  t.ctx.vapid.pub = v.pub; t.ctx.vapid.priv = v.priv; t.ctx.vapid.ts = t.ctx.Date.now();
  const rB = await makeRecipient();
  t.ctx.Push.ingressSub({ v: 1, id: 'devB', sub: { endpoint: 'https://push.example.com/epB', keys: { p256dh: rB.pub, auth: 'authB' } }, vk: v.pub, ts: t.ctx.Date.now() });
  await t.ctx.Push.fanout({ type: 'text', text: 'hi', name: 'Alice' });
  await t.app.flush();
  check('n4j Fan-out POST sends Content-Type: application/octet-stream (RFC 8030)', t.fetchCalls.length === 1 && t.fetchCalls[0].opts.headers['Content-Type'] === 'application/octet-stream', JSON.stringify(t.fetchCalls.map((c) => c.opts.headers)));
  check('n4j2 Debug counter records the successful fan-out', t.ctx.Push._debug.fanout === 1 && t.ctx.Push._debug.fanoutOk === 1 && t.ctx.Push._debug.fanoutFail === 0, JSON.stringify(t.ctx.Push._debug));
}
{
  const t = makeApp();
  check('n4k The MQTT subscribe list covers every published topic incl. the pushsub wildcard',
    t.ctx.MQTT_TOPICS.includes('gc-aaaaaaaaaa/pushsub/#') && t.ctx.MQTT_TOPICS.includes('gc-aaaaaaaaaa/pushsub') && t.ctx.MQTT_TOPICS.includes('gc-aaaaaaaaaa/meta') && t.ctx.MQTT_TOPICS.includes('gc-aaaaaaaaaa/keybundle'));
  check('n4k2 Per-device pushsub topics are derived from the shared topic', t.ctx.pushSubTopicFor('devX') === 'gc-aaaaaaaaaa/pushsub/devX');
}
{
  const t = makeApp({ existingSub: fakeSub('https://push.example.com/ep1') });
  t.reg.pushManager._sub.unsubscribe = async () => { t.unsubscribed = true; };
  t.ctx.client = { connected: true, publish: (topic, payload, opts) => { t.rawPublishes.push({ topic, payload, opts }); } };
  t.ctx.Notif.setEnabled(false);
  await t.app.flush();
  check('n4l Turning notifications off unsubscribes from push', t.unsubscribed === true);
  check('n4l2 ...and clears the retained subscription', t.rawPublishes.some((p) => p.topic === 'gc-aaaaaaaaaa/pushsub/' + t.ctx.myId && p.payload === '' && p.opts && p.opts.retain === true), JSON.stringify(t.rawPublishes));
}

// --- §5: App-icon badge ----------------------------------------------------
{
  const t = makeApp();
  t.app.doc.hidden = true;
  await addOther(t, { id: 'n5a-1', text: 'first' });
  check('n5a Background message sets the badge to 1', t.badgeCalls.some((c) => c.type === 'set' && c.n === 1) && t.app.ls('gc_unread_badge') === '1', JSON.stringify(t.badgeCalls));
  await addOther(t, { id: 'n5a-2', text: 'second' });
  check('n5b Second background message raises the badge to 2', t.badgeCalls.some((c) => c.type === 'set' && c.n === 2) && t.app.ls('gc_unread_badge') === '2');
  t.app.doc.hidden = false;
  t.app.doc.dispatch('visibilitychange');
  check('n5c Opening the chat clears the badge', t.badgeCalls.some((c) => c.type === 'clear') && t.app.ls('gc_unread_badge') === '0', JSON.stringify(t.badgeCalls));
  check('n5c2 Opening the chat tells the worker to reset its counter', t.swMessages.some((m) => m.type === 'gc-badge-reset'));
}
{
  const t = makeApp();
  t.app.doc.hidden = true;
  t.ctx.Notif.setEnabled(false);
  await addOther(t, { id: 'n5d-off' });
  check('n5d No badge when notifications are switched off', !t.badgeCalls.some((c) => c.type === 'set'));
}
{
  const t = makeApp({ permission: 'denied' });
  t.app.doc.hidden = true;
  await addOther(t, { id: 'n5d-den' });
  check('n5d2 No badge when permission is denied', !t.badgeCalls.some((c) => c.type === 'set'));
}
{
  const t = makeApp();
  delete t.ctx.navigator.setAppBadge;
  delete t.ctx.navigator.clearAppBadge;
  t.app.doc.hidden = true;
  await addOther(t, { id: 'n5e-noapi' });
  check('n5e No badge API, no crash, count still tracked', t.app.ls('gc_unread_badge') === '1');
}
{
  const sw = makeSW();
  await fireSW(sw, 'message', { data: { type: 'gc-rooms', rooms: ['gc-aaaaaaaaaa'] } });
  await fireSW(sw, 'push', { data: { json: () => ({ g: 'gc-aaaaaaaaaa', t: 'Alpha', from: 'Alice', preview: 'hello' }) }, waitUntil: () => {} });
  check('n5f SW push sets the badge to 1', sw.badgeCalls.some((c) => c.type === 'set' && c.n === 1), JSON.stringify(sw.badgeCalls));
  await fireSW(sw, 'push', { data: { json: () => ({ g: 'gc-aaaaaaaaaa', t: 'Alpha', from: 'Bob', preview: 'second' }) }, waitUntil: () => {} });
  check('n5f2 Second SW push raises the badge to 2', sw.badgeCalls.some((c) => c.type === 'set' && c.n === 2));
  await fireSW(sw, 'notificationclick', { notification: { close: () => {} }, waitUntil: () => {} });
  check('n5g Tapping the notification clears the badge', sw.badgeCalls.some((c) => c.type === 'clear'));
  await fireSW(sw, 'push', { data: { json: () => ({ g: 'gc-aaaaaaaaaa', t: 'Alpha', from: 'Carol', preview: 'third' }) }, waitUntil: () => {} });
  check('n5g2 After the tap, the next push badges from 1 again', sw.badgeCalls.filter((c) => c.type === 'set' && c.n === 1).length === 2);
  for (const fn of (sw.listeners.message || [])) fn({ data: { type: 'gc-badge-reset' } });
  check('n5h A gc-badge-reset message clears the badge', sw.badgeCalls.filter((c) => c.type === 'clear').length === 2);
}
{
  const sw = makeSW();
  await fireSW(sw, 'message', { data: { type: 'gc-rooms', rooms: ['gc-aaaaaaaaaa'] } });
  sw.clients._list = [{ url: 'https://x-group.is-a.dev/', visibilityState: 'visible', focus: async () => {} }];
  await fireSW(sw, 'push', { data: { json: () => ({ g: 'gc-aaaaaaaaaa', t: 'Alpha', from: 'Alice', preview: 'hello' }) }, waitUntil: () => {} });
  check('n5i SW skips the push when the user is looking at the chat', sw.shown.length === 0 && !sw.badgeCalls.some((c) => c.type === 'set'));
}
{
  const sw = makeSW({ noNavigator: true });
  await fireSW(sw, 'message', { data: { type: 'gc-rooms', rooms: ['gc-aaaaaaaaaa'] } });
  await fireSW(sw, 'push', { data: { json: () => ({ g: 'gc-aaaaaaaaaa', t: 'Alpha', from: 'Alice', preview: 'hello' }) }, waitUntil: () => {} });
  check('n5j SW push works with no Badging API (banner only)', sw.shown.length === 1);
}

// --- Share location -------------------------------------------------------
{
  const t = makeApp();
  t.ctx.$('attachLocBtn').click();
  const m = t.ctx.messages.find((x) => x.type === 'location');
  check('n3a Share location sends a location message with coordinates', !!m && m.lat === 1.234567 && m.lng === 2.345678);
  const { frag } = t.ctx.buildMessageWrap(m, '');
  let html = '';
  for (const ch of frag.children) html += (ch.innerHTML || '') + (ch.textContent || '');
  check('n3b Location bubble renders an OpenStreetMap link', html.includes('openstreetmap.org') && html.includes('mlat=1.234567') && html.includes('1.23457'));
  check('n3c Location is searchable by coordinates', t.ctx.searchTextOf(m).includes('1.234567') && t.ctx.searchTextOf(m).includes('2.345678'));
  const fwd = t.ctx.forwardMessage(m);
  check('n3d Location forwards as coordinates', !!fwd && fwd.type === 'location' && fwd.lat === 1.234567 && fwd.lng === 2.345678);
  check('n3e Location reply snippet', t.ctx.replySnippet(m) === 'Location');
}
{
  const t = makeApp();
  t.setGeoMode('denied');
  t.ctx.$('attachLocBtn').click();
  check('n3f Denied location sends nothing', !t.ctx.messages.some((x) => x.type === 'location'));
  check('n3g Denied location shows a plain error toast', t.ctx.$('toast').textContent.includes('Could not get your location'));
}
{
  const t = makeApp();
  delete t.ctx.navigator.geolocation;
  t.ctx.$('attachLocBtn').click();
  check('n3h Unavailable geolocation sends nothing, just a toast', !t.ctx.messages.some((x) => x.type === 'location') && t.ctx.$('toast').textContent.includes('not available'));
}

// --- §6: DM push without a default group (phase 1) -----------------
// There is no shared/default room any more, so there is no global
// pushsub store: a subscription is learned only in its own room.
// A DM fan-out reaches a peer whose subscription was learned in
// that DM; a first DM to a never-opened chat wakes a closed phone
// only via the server push leg or when the peer next opens the app.
{
  const t = makeApp({ newSub: fakeSub('https://push.example.com/ep1') });
  const v = await makeVapid();
  t.ctx.vapid.pub = v.pub; t.ctx.vapid.priv = v.priv; t.ctx.vapid.ts = t.ctx.Date.now();
  await t.ctx.Push.ensureSubscription(true);
  await t.app.flush();
  const dev = t.published.filter((p) => p.topic === 'gc-aaaaaaaaaa/pushsub/' + t.ctx.myId);
  check('n6a Subscription payload carries my Nostr pubkey', dev.length === 1 && dev[0].obj.pub === t.ctx.myNostrPub(), JSON.stringify(dev.map((p) => p.obj)));
}
{
  const t = makeApp();
  const v = await makeVapid();   /* the DM room's VAPID keypair */
  const rPeer = await makeRecipient();
  const peerPub = 'b'.repeat(64);
  t.ctx.ensureDM(peerPub);
  t.ctx.switchDM(peerPub);
  await t.app.flush();
  t.ctx.vapid.pub = v.pub; t.ctx.vapid.priv = v.priv; t.ctx.vapid.ts = t.ctx.Date.now();
  /* The peer subscription, learned in this DM room. */
  t.ctx.Push.ingressSub({ v: 1, id: 'devPeer', pub: peerPub, sub: { endpoint: 'https://push.example.com/epPeer', keys: { p256dh: rPeer.pub, auth: 'authPeer' } }, vk: v.pub, ts: t.ctx.Date.now() });
  await t.ctx.Push.fanout({ type: 'text', text: 'hello first time', name: 'Alice' });
  await t.app.flush();
  check('n6b DM fan-out reaches the peer via their DM-room subscription', t.fetchCalls.some((c) => c.url === 'https://push.example.com/epPeer'), JSON.stringify(t.fetchCalls.map((c) => c.url)));
  const c0 = t.fetchCalls.find((c) => c.url === 'https://push.example.com/epPeer');
  check('n6b2 ...signed with the DM room key', !!c0 && c0.opts.headers.Authorization.includes(', k=' + v.pub));
  const dec = await decryptPush(c0.opts.body, rPeer.kp.privateKey, rPeer.pubRaw);
  check('n6b3 ...and the payload is the DM room with the preview', JSON.parse(dec.pt).g === t.ctx.dmRoomId(t.ctx.myNostrPub(), peerPub) && JSON.parse(dec.pt).preview === 'hello first time');
}
{
  const t = makeApp();
  const peerPub = 'b'.repeat(64);
  t.ctx.ensureDM(peerPub);
  t.ctx.switchDM(peerPub);
  await t.app.flush();
  /* No global store exists to learn a stranger subscription from,
     and a background pushsub for the removed group is dropped. */
  t.ctx.handleBackgroundEvent('max-global-chat-v1', 'pushsub', { v: 1, id: 'devStranger', pub: 'c'.repeat(64), sub: { endpoint: 'https://push.example.com/epStranger', keys: { p256dh: 'x', auth: 'y' } }, vk: 'vk', ts: t.ctx.Date.now() });
  await t.ctx.Push.fanout({ type: 'text', text: 'private dm', name: 'Alice' });
  await t.app.flush();
  check('n6c No global push store; a DM preview is never POSTed to a stranger endpoint', t.ctx.pushSubsGlobal === undefined && typeof t.ctx.Push.ingressGlobalSub === 'undefined' && t.fetchCalls.length === 0, JSON.stringify(t.fetchCalls.map((c) => c.url)));
}
{
  const t = makeApp();
  const v = await makeVapid();
  const gid = t.ctx.createGroup('Second Group');
  await t.app.flush();
  t.ctx.vapid.pub = v.pub; t.ctx.vapid.priv = v.priv; t.ctx.vapid.ts = t.ctx.Date.now();
  t.ctx.handleBackgroundEvent('max-global-chat-v1', 'pushsub', { v: 1, id: 'devG', pub: 'd'.repeat(64), sub: { endpoint: 'https://push.example.com/epG', keys: { p256dh: 'x', auth: 'y' } }, vk: v.pub, ts: t.ctx.Date.now() });
  check('n6d0 A removed-group background pushsub is dropped, not stored anywhere', !t.ctx.pushSubs.devG && t.ctx.pushSubsGlobal === undefined);
  await t.ctx.Push.fanout({ type: 'text', text: 'group hello', name: 'Alice' });
  await t.app.flush();
  check('n6d Group fan-out uses only this room subscriptions', t.fetchCalls.length === 0, JSON.stringify(t.fetchCalls.map((c) => c.url)));
}
{
  const t = makeApp();
  const peerPub = 'b'.repeat(64);
  t.ctx.ensureDM(peerPub);
  t.ctx.switchDM(peerPub);
  await t.app.flush();
  const v = await makeVapid();
  t.ctx.vapid.pub = v.pub; t.ctx.vapid.priv = v.priv; t.ctx.vapid.ts = t.ctx.Date.now();
  t.ctx.vapidPublishedTs = 0;
  t.published.length = 0;
  const ok = t.ctx.Push.ensureVapidPublished();
  const dmId = t.ctx.dmRoomId(t.ctx.myNostrPub(), peerPub);
  check('n6e A DM publishes its minimal meta carrying the VAPID key', ok === true && t.published.some((p) => p.topic === dmId + '/meta' && p.obj.vapidPub === v.pub), JSON.stringify(t.published.map((p) => p.topic || p.chan)));
  t.published.length = 0;
  const ok2 = t.ctx.Push.ensureVapidPublished();
  check('n6e2 Once published, it is not re-published again', ok2 === true && t.published.length === 0);
  const v2 = await makeVapid();
  const ts2 = t.ctx.Date.now() + 1000;
  t.ctx.applyMeta({ v: 1, ts: ts2, disappear: 0, disappearTs: 0, e2ee: true, e2eeTs: ts2, vapidPub: v2.pub, vapidPriv: v2.priv, vapidTs: ts2 }, ts2);
  check('n6e3 A newer peer key is adopted in the DM', t.ctx.vapid.pub === v2.pub);
  t.published.length = 0;
  t.ctx.Push.ensureVapidPublished();
  check('n6e4 ...and the adopted key is published in the DM meta', t.published.some((p) => p.topic === dmId + '/meta' && p.obj.vapidPub === v2.pub), JSON.stringify(t.published.map((p) => p.topic || p.chan)));
}
{
  const t = makeApp();
  const peerPub = 'b'.repeat(64);
  t.ctx.ensureDM(peerPub);
  t.ctx.switchDM(peerPub);
  await t.app.flush();
  check('n6f MQTT never subscribes to removed-group topics while in a DM', !JSON.stringify(t.ctx.desiredMqttTopics()).includes('max-global-chat-v1'));
  check('n6f2 Nostr filters never include the removed group while in a DM', !JSON.stringify(t.ctx.nostrFilters()).includes('max-global-chat-v1'));
  t.ctx.handleBackgroundEvent('max-global-chat-v1', 'pushsub', { v: 1, id: 'devR', pub: 'e'.repeat(64), sub: { endpoint: 'https://push.example.com/epR', keys: { p256dh: 'x', auth: 'y' } }, vk: 'vk', ts: t.ctx.Date.now() });
  check('n6f3 A background removed-group pushsub is dropped', !t.ctx.pushSubs.devR && t.ctx.pushSubsGlobal === undefined);
}
{
  const t = makeApp();
  check('n6f4 In a real group there is exactly one pushsub filter for that group (no duplicate, no global)', t.ctx.nostrFilters().filter((f) => f['#c'] && f['#c'][0] === 'pushsub' && f['#g'][0] === 'gc-aaaaaaaaaa').length === 1 && !JSON.stringify(t.ctx.nostrFilters()).includes('max-global-chat-v1'));
}
{
  const t = makeApp();
  const peerPub = 'b'.repeat(64);
  t.ctx.ensureDM(peerPub);
  t.ctx.switchDM(peerPub);
  await t.app.flush();
  const before = Object.keys(t.ctx.pushSubs).length;
  t.ctx.Push.ingressSub({ v: 1, id: 'bad1', pub: 'x', sub: { endpoint: 'http://not-https/x', keys: { p256dh: 'x', auth: 'y' } }, ts: t.ctx.Date.now() });
  t.ctx.Push.ingressSub({ v: 1, id: t.ctx.myId, pub: t.ctx.myNostrPub(), sub: { endpoint: 'https://push.example.com/e', keys: { p256dh: 'x', auth: 'y' } }, ts: t.ctx.Date.now() });
  t.ctx.Push.ingressSub({ v: 1, id: 'old1', pub: 'e'.repeat(64), sub: { endpoint: 'https://push.example.com/e2', keys: { p256dh: 'x', auth: 'y' } }, ts: t.ctx.Date.now() - 8 * 24 * 3600 * 1000 });
  check('n6k Bad / own / stale room subscriptions are ignored', Object.keys(t.ctx.pushSubs).length === before);
}
{
  const t = makeApp();
  const peer = 'a'.repeat(64);
  t.ctx.ensureDM(peer);
  await t.app.flush();
  const posted = t.swMessages.filter((m) => m && m.type === 'gc-rooms');
  check('n6j Page posts its Nostr pubkey with the room list', posted.length >= 1 && posted[posted.length - 1].pub === t.ctx.myNostrPub(), JSON.stringify(t.swMessages));
}

// --- §6 (SW): the worker accepts a push for a DM addressed to me ------
{
  sharedCacheStore.clear();
  const MY_PUB = 'c'.repeat(64);
  const MY_DM = 'dm-' + 'c'.repeat(24) + '-' + 'd'.repeat(24);
  const OTHER_DM = 'dm-' + 'd'.repeat(24) + '-' + 'e'.repeat(24);
  const pushFor = (g) => ({ data: { json: () => ({ g, t: 'Chat', from: 'Alice', preview: 'hello' }) }, waitUntil: () => {} });
  const sw = makeSW({ sharedCache: true });
  await fireSW(sw, 'message', { data: { type: 'gc-rooms', rooms: ['gc-aaaaaaaaaa'], pub: MY_PUB } });
  await fireSW(sw, 'push', pushFor(MY_DM));
  check('n6g SW shows a push for a first-contact DM addressed to me', sw.shown.length === 1 && sw.shown[0].opts.body === 'Alice: hello');
  await fireSW(sw, 'push', pushFor(OTHER_DM));
  check('n6g2 SW still drops a DM between two other people', sw.shown.length === 1);
  await fireSW(sw, 'push', pushFor('gc-notmyroom'));
  check('n6g3 SW still drops a group I am not in', sw.shown.length === 1);
}
{
  sharedCacheStore.clear();
  const MY_PUB = 'c'.repeat(64);
  const MY_DM = 'dm-' + 'c'.repeat(24) + '-' + 'd'.repeat(24);
  const sw1 = makeSW({ sharedCache: true });
  await fireSW(sw1, 'message', { data: { type: 'gc-rooms', rooms: ['gc-aaaaaaaaaa'], pub: MY_PUB } });
  await new Promise((r) => setImmediate(r));   /* let the async Cache API put land */
  const sw2 = makeSW({ sharedCache: true });
  await fireSW(sw2, 'push', { data: { json: () => ({ g: MY_DM, t: 'Chat', from: 'Alice', preview: 'hello after restart' }) }, waitUntil: () => {} });
  check('n6h A restarted worker still accepts a first-contact DM push from the persisted pubkey', sw2.shown.length === 1 && sw2.shown[0].opts.body === 'Alice: hello after restart');
}
{
  sharedCacheStore.clear();
  const MY_DM = 'dm-' + 'c'.repeat(24) + '-' + 'd'.repeat(24);
  const sw = makeSW({ sharedCache: true });
  await fireSW(sw, 'message', { data: { type: 'gc-rooms', rooms: ['gc-aaaaaaaaaa'], pub: 'not-a-key' } });
  await fireSW(sw, 'push', { data: { json: () => ({ g: MY_DM, t: 'Chat', from: 'Alice', preview: 'hello' }) }, waitUntil: () => {} });
  check('n6i A malformed pubkey is ignored (DM push still dropped, no crash)', sw.shown.length === 0);
}

// --- B-3: granting permission actually enables notifications ------
{
  const t = makeApp({ permission: 'default', requestResult: 'granted' });
  t.ctx.notifPrefs.enabled = false;
  t.ctx.renderNotifSection();
  let subCalls = 0;
  const origSub = t.ctx.Push.ensureSubscription;
  t.ctx.Push.ensureSubscription = function (...a) { subCalls++; return origSub.apply(this, a); };
  check('n7a the toggle shows Off while permission is still default (real state, not the stored pref)',
    t.ctx.$('notifToggleBtn').textContent === 'Off');
  t.ctx.$('notifToggleBtn').click();
  await t.app.flush();
  check('n7b granting permission via the toggle actually enables notifications and calls the subscribe path',
    t.ctx.notifPrefs.enabled === true && t.ctx.Notif.enabled() === true && subCalls >= 1);
  check('n7c the toggle now reads On (real permission state)',
    t.ctx.$('notifToggleBtn').textContent === 'On');
}
{
  const t = makeApp({ permission: 'denied' });
  const requestedBefore = FakeNotification.requested;
  t.ctx.$('notifToggleBtn').click();
  check('n7d a denied permission is never re-asked from the toggle, and the toggle stays Off',
    FakeNotification.requested === requestedBefore && t.ctx.$('notifToggleBtn').textContent === 'Off');
}
{
  const t = makeApp({ permission: 'granted' });
  t.ctx.Notif.setEnabled(false);
  check('n7e turning notifications off via setEnabled shows Off',
    t.ctx.$('notifToggleBtn').textContent === 'Off');
  t.ctx.$('notifToggleBtn').click();
  check('n7f turning them back on via the toggle re-enables (subscribe path runs)',
    t.ctx.notifPrefs.enabled === true && t.ctx.$('notifToggleBtn').textContent === 'On');
}

// --- §8: Permissions section (Settings) ---------------------------
// The app asks the browser directly for notifications and location,
// instead of leaving it to chance. Location is asked with a one-shot
// read that sends nothing — the browser only prompts when a site
// actually reads the location.
{
  const t = makeApp();
  t.ctx.renderPermSection();
  check('n8a the Permissions section has both buttons', !!t.ctx.$('permNotifBtn') && !!t.ctx.$('permLocBtn'));
  t.ctx.$('permLocBtn').click();
  check('n8b Allow location asks the browser (one-shot read, sends no message) and shows allowed', t.ctx.localStorage.getItem('gc_loc_perm') === 'granted' && String(t.ctx.$('permLocState').textContent || '').includes('allowed') && !t.ctx.messages.some((x) => x.type === 'location'));
}
{
  const t = makeApp();
  // Opening Settings renders the Permissions section (it lives in
  // Settings, not Group info — a live check found it missing from
  // Settings because it had been placed in Group info).
  t.ctx.renderSettings();
  // Audit fix round: the duplicate "Allow notifications" permission
  // button was removed — one Notifications toggle only. Its leftover
  // unguarded listener killed boot live (12 Dec); ax20 guards the
  // class. Permissions now renders the location row only.
  const markup = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  check('n8d opening Settings renders the Permissions section (location label filled; no duplicate Allow-notifications button)', String(t.ctx.$('permLocState').textContent || '').length > 0 && !!t.ctx.$('permLocBtn') && !/id="permNotifBtn"/.test(markup) && !/id="permNotifState"/.test(markup));
}
{
  const t = makeApp({ permission: 'default' });
  const requestedBefore = FakeNotification.requested;
  t.ctx.renderSettings();
  t.ctx.$('notifToggleBtn').click();
  check('n8c the single Notifications toggle asks the browser for permission', FakeNotification.requested === requestedBefore + 1);
}

console.log(`\n${pass} passed, ${fail} failed${fail ? ' — FAILURES: ' + failures.join('; ') : ''}`);
process.exit(fail ? 1 : 0);

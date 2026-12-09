// First-chat identity setup harness tests (9 Dec 2026).
//
// The user request: new members join with NO username; when they
// first try to send, a setup sheet asks them to choose a username
// and create a password (their 4-char ID shown with them), saved
// like a website account signup — a real <form> with username /
// new-password autocomplete so Chrome offers to save the
// credential. The username is saved as the display name (LS +
// IndexedDB mirror) and published in the profile/hello; the
// password is stored ONLY as a local SHA-256 hash (salted with the
// device id), never sent anywhere. Settings gets an identity card
// (username + ID + password state) with a Lock toggle (default
// OFF); when locked, the app asks for the password on next open
// before the identity can be used. Joining/reading stay free.
// Single-ID rule: the setup attaches to the EXISTING device
// identity and never mints a new code or device id.
//
// Run: node test-login.mjs   (exit 0 = all checks pass)
import { loadApp } from './harness.mjs';
import { readFileSync } from 'node:fs';
import { initSync } from '../signal_wasm.js';
import * as Sig from '../signal_wasm.js';
import { generateSecretKey, getPublicKey, finalizeEvent, verifyEvent } from '../tools/e2ee-prototype/node_modules/nostr-tools/lib/esm/index.js';
import { webcrypto } from 'node:crypto';
import crypto from 'node:crypto';

initSync({ module: readFileSync(new URL('../signal_wasm_bg.wasm', import.meta.url)) });

let pass = 0, fail = 0; const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS: ' + name); }
  else { fail++; failures.push(name); console.log('FAIL: ' + name + (extra ? ' — ' + extra : '')); }
}

const HTML = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
function tag(re) { return re.test(HTML); }

// One member: an app instance with real crypto, a Nostr key, and
// stubbed transports that record everything it publishes — the same
// pattern as test-dm-offline. App state/functions live on ctx;
// harness controls (tick/flush/ls/lsDump) live on app.
function makeMember(opts = {}) {
  const app = loadApp({ withWindowEvents: true, ...opts });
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
  const relay = { events: [], ids: new Set() };
  ctx.publish = (topic, obj) => { out.push({ via: 'mqtt', topic, obj }); return true; };
  ctx.nostrPublishEventToRelays = (ev, relays) => { if (!ev || !ev.id) return Promise.resolve([false]); relay.events.push(ev); relay.ids.add(ev.id); out.push({ via: 'nostr-ev', ev }); return Promise.resolve([true]); };
  const send = async (m) => { const r = ctx.sendMessage(m); app.tick(1100); await app.flush(); await app.flush(); return r; };
  const msgWithText = (t) => (ctx.messages || []).find((m) => m && m.text === t);
  const drain = async () => { await app.flush(); await app.flush(); await app.flush(); };
  /* Wait for a condition that depends on a real async op. WebCrypto's
     subtle.digest runs off the fake clock and can outlast a fixed
     number of flushes under load, which flaked lge/lgf about 1 run
     in 6. Polls with real yields until the condition holds (or the
     bound is hit); the caller still ticks the fake clock afterwards
     for the app's own timers. */
  const waitFor = async (cond, tries = 60) => {
    for (let i = 0; i < tries; i++) { if (cond()) return true; await app.flush(); }
    return cond();
  };
  return { app, ctx, out, relay, send, msgWithText, drain, waitFor };
}

const PW = 'rosebud-99';
function sha256Hex(s) { return crypto.createHash('sha256').update(s, 'utf8').digest('hex'); }

async function main() {

  // ---- static checks: the form + autocomplete + ID plumbing ---------
  check('lg0 setup form is a real <form> with a username field', tag(/<form id="setupForm"/));
  check('lg0 setup username field has autocomplete="username"', tag(/id="setupName"[^>]*autocomplete="username"/));
  check('lg0 setup password field has autocomplete="new-password"', tag(/id="setupPass"[^>]*autocomplete="new-password"/));
  check('lg0 sign-in form is a real <form>', tag(/<form id="signinForm"/));
  check('lg0 sign-in username field has autocomplete="username"', tag(/id="signinUser"[^>]*autocomplete="username"/));
  check('lg0 sign-in password field has autocomplete="current-password"', tag(/id="signinPass"[^>]*autocomplete="current-password"/));
  check('lg0 setup sheet, sign-in screen and Settings card all have an ID element', tag(/id="setupIdCode"/) && tag(/id="signinIdCode"/) && tag(/id="settingsIdLine"/));
  check('lg0 setup submit button is a submit button labelled Save & send', tag(/type="submit"[^>]*>Save &amp; send</));
  check('lg0 setup sheet hashes the password before saving (SHA-256 via crypto.subtle)', tag(/function hashPassword/) && tag(/crypto\.subtle\.digest\('SHA-256'/));
  check('lg0 setup sheet stores only the hash (LS_PW_HASH) and never the password', tag(/LS_PW_HASH\s*=\s*'gc_pw_hash'/) && tag(/function setPwHash/));
  check('lg0 the profile carries only id/name/code/country/photo (no password field)', tag(/id:myId, name:myName, code:UserCode\.code\(\)/));

  // ---- (a) a new profile has no adopted name at join --------------
  const A = makeMember();
  await A.drain();
  check('lga fresh member has no adopted name (myName is empty)', A.ctx.myName === '');
  check('lga fresh member is still identified by a code + device id', typeof A.ctx.UserCode.code() === 'string' && A.ctx.UserCode.code().length >= 4 && typeof A.ctx.myId === 'string' && A.ctx.myId.indexOf('u_') === 0);
  check('lga fresh member home title shows the Someone + code fallback', String(A.ctx.$('homeTitle').textContent || '').indexOf('Someone') === 0);
  check('lga fresh member home title carries their code', String(A.ctx.$('homeTitle').textContent || '').indexOf(A.ctx.UserCode.code()) !== -1);

  // ---- (b) a first send opens the setup sheet and sends NOTHING ---
  const codeA = A.ctx.UserCode.code(), idA = A.ctx.myId;
  const outBefore = A.out.length, msgsBefore = (A.ctx.messages || []).length;
  const gated = A.ctx.sendMessage({ type: 'text', text: 'first hello' });
  A.app.tick(1100); await A.drain();
  check('lgb first send opens the setup sheet', A.ctx.$('setupSheetBg').classList.contains('open'));
  check('lgb first send sends nothing (no publish)', A.out.length === outBefore);
  check('lgb first send sends nothing (no message stored)', (A.ctx.messages || []).length === msgsBefore);
  check('lgb first send leaves the gated promise pending until the user answers', typeof gated.then === 'function');
  check('lgb setup sheet pre-fills a suggested username', (A.ctx.$('setupName').value || '').length > 0);
  check('lgb setup sheet shows the member ID', A.ctx.$('setupIdCode').textContent === codeA);

  // ---- (c) saving adopts the name, stores the hash, sends --------
  A.ctx.$('setupName').value = 'ChosenName';
  A.ctx.$('setupPass').value = PW;
  A.ctx.$('setupForm').dispatch('submit', { preventDefault: function() {} });
  await A.waitFor(() => !!A.app.ls('gc_pw_hash'));   /* the async hash must land before the checks below */
  A.app.tick(1100); await A.drain();
  A.app.tick(1100); await A.drain();   /* the queued send is flushed after the async hash; its publish timer needs a tick after that */
  const storedHash = A.app.ls('gc_pw_hash');
  const expectedHash = sha256Hex(idA + ':' + PW);
  check('lgc saving adopts the chosen name in memory', A.ctx.myName === 'ChosenName');
  check('lgc saving stores the name in localStorage (same store as renames)', A.app.ls('gc_display_name') === 'ChosenName');
  check('lgc saving stores a 64-hex SHA-256 hash of device id + password', typeof storedHash === 'string' && /^[0-9a-f]{64}$/.test(storedHash) && storedHash === expectedHash);
  check('lgc saving closes the setup sheet', !A.ctx.$('setupSheetBg').classList.contains('open'));
  check('lgc saving publishes the adopted name in the profile', A.out.some((e) => e.obj && e.obj.name === 'ChosenName' && e.obj.id === idA));
  check('lgc saving publishes the code with the name in the profile', A.out.some((e) => e.obj && e.obj.name === 'ChosenName' && e.obj.code === codeA));
  check('lgc saving sends the queued message after the setup', !!A.msgWithText('first hello'));
  check('lgc the plaintext password never appears in any published payload', !JSON.stringify(A.out).includes(PW) && !JSON.stringify(A.relay.events).includes(PW));
  check('lgc the plaintext password never appears in any stored value', !JSON.stringify(A.app.lsDump()).includes(PW));
  check('lgc the plaintext password never appears in the profile payload', !JSON.stringify(A.out.filter((e) => e.obj && e.obj.name === 'ChosenName')).includes(PW));

  // ---- (d) cancel saves nothing, sends nothing, prompts again -----
  const B = makeMember();
  await B.drain();
  const codeB = B.ctx.UserCode.code(), idB = B.ctx.myId;
  const outB = B.out.length;
  B.ctx.sendMessage({ type: 'text', text: 'cancelled hello' });
  B.app.tick(1100); await B.drain();
  check('lgd cancel: the setup sheet opens for a fresh member', B.ctx.$('setupSheetBg').classList.contains('open'));
  B.ctx.$('setupName').value = 'ShouldNotSave';
  B.ctx.$('setupPass').value = PW;
  B.ctx.$('setupCancelBtn').dispatch('click');
  await B.drain();
  check('lgd cancel closes the sheet', !B.ctx.$('setupSheetBg').classList.contains('open'));
  check('lgd cancel saves no name', B.ctx.myName === '' && B.app.ls('gc_display_name') == null);
  check('lgd cancel stores no password hash', B.app.ls('gc_pw_hash') == null);
  check('lgd cancel sends nothing', !B.msgWithText('cancelled hello') && B.out.length === outB);
  B.ctx.sendMessage({ type: 'text', text: 'second try' });
  B.app.tick(1100); await B.drain();
  check('lgd cancel: the next send prompts again', B.ctx.$('setupSheetBg').classList.contains('open'));
  check('lgd cancel: the member still has the same code + device id', B.ctx.UserCode.code() === codeB && B.ctx.myId === idB);

  // ---- (e) the ID is shown with username + password everywhere -----
  const E = makeMember();
  await E.drain();
  const codeE = E.ctx.UserCode.code();
  E.ctx.sendMessage({ type: 'text', text: 'id check' });
  E.app.tick(1100); await E.drain();
  check('lge setup sheet shows the ID with the username + password', E.ctx.$('setupIdCode').textContent === codeE && codeE.length >= 4);
  E.ctx.$('setupName').value = 'IdPerson';
  E.ctx.$('setupPass').value = PW;
  E.ctx.$('setupForm').dispatch('submit', { preventDefault: function() {} });
  await E.waitFor(() => !E.ctx.$('setupSheetBg').classList.contains('open'));   /* the sheet closes only after the async hash + save */
  E.app.tick(1100); await E.drain();
  E.app.tick(1100); await E.drain();
  E.ctx.renderSettings();
  const idLine = String(E.ctx.$('settingsIdLine').textContent || '');
  check('lge Settings identity card shows the username', idLine.indexOf('IdPerson') !== -1);
  check('lge Settings identity card shows the ID', idLine.indexOf(codeE) !== -1);
  check('lge Settings identity card shows the password is set', String(E.ctx.$('settingsIdPwState').textContent || '') === 'Set on this device');

  // ---- (f) the lock, when on, blocks the identity until the correct password ----
  const seedF = {
    gc_display_name: 'LockedUser',
    gc_uid: 'u_locktest1',
    gc_user_code_v1: JSON.stringify({ seq: 1, code: '1NTP', provisional: false }),
    gc_pw_hash: sha256Hex('u_locktest1:secret123'),
    gc_id_lock: '1',
  };
  const F = makeMember({ seedLocalStorage: seedF });
  await F.drain();
  check('lgf lock on: the sign-in screen shows on open', F.ctx.$('signinBg').classList.contains('open'));
  check('lgf lock on: the sign-in screen prefills the username', F.ctx.$('signinUser').value === 'LockedUser');
  check('lgf lock on: the sign-in screen shows the ID', F.ctx.$('signinIdCode').textContent === '1NTP');
  check('lgf lock on: the identity is locked until a password is given', F.ctx.identityLocked === true);
  // A send while locked asks to sign in and sends nothing.
  F.ctx.sendMessage({ type: 'text', text: 'locked hello' });
  F.app.tick(1100); await F.drain();
  check('lgf lock on: a send while locked sends nothing', !F.msgWithText('locked hello'));
  // A wrong password is rejected and the identity stays locked.
  F.ctx.$('signinPass').value = 'wrong-password';
  F.ctx.$('signinForm').dispatch('submit', { preventDefault: function() {} });
  await F.waitFor(() => (F.ctx.$('signinError').textContent || '').length > 0);   /* the error shows only after the async hash */
  await F.drain();
  check('lgf lock on: a wrong password is rejected', F.ctx.identityLocked === true && F.ctx.$('signinBg').classList.contains('open'));
  check('lgf lock on: a wrong password shows an error', (F.ctx.$('signinError').textContent || '').length > 0);
  check('lgf lock on: a wrong password still sends nothing', !F.msgWithText('locked hello'));
  // The right password signs in — and the queued send then goes out.
  F.ctx.$('signinPass').value = 'secret123';
  F.ctx.$('signinForm').dispatch('submit', { preventDefault: function() {} });
  await F.waitFor(() => F.ctx.identityLocked === false);   /* unlock happens only after the async hash matches */
  F.app.tick(1100); await F.drain();
  F.app.tick(1100); await F.drain();
  check('lgf lock on: the correct password signs in', F.ctx.identityLocked === false && !F.ctx.$('signinBg').classList.contains('open'));
  check('lgf lock on: the queued send goes out after signing in', !!F.msgWithText('locked hello'));

  // Browse without signing in: reading stays free, identity stays locked.
  const G = makeMember({ seedLocalStorage: seedF });
  await G.drain();
  G.ctx.$('signinBrowseBtn').dispatch('click');
  await G.drain();
  check('lgf browse without signing in closes the screen', !G.ctx.$('signinBg').classList.contains('open'));
  check('lgf browse without signing in leaves the identity locked', G.ctx.identityLocked === true);
  check('lgf browse without signing in still allows reading (messages list exists)', Array.isArray(G.ctx.messages));

  // ---- (g) existing members with a name are never prompted --------
  const H = makeMember({ seedLocalStorage: { gc_display_name: 'OldHand', gc_uid: 'u_oldhand1', gc_user_code_v1: JSON.stringify({ seq: 1, code: '1NTP', provisional: false }) } });
  await H.drain();
  check('lgg existing member keeps their name', H.ctx.myName === 'OldHand');
  const rH = H.send({ type: 'text', text: 'no prompt needed' });
  await rH;
  check('lgg existing member is never shown the setup sheet', !H.ctx.$('setupSheetBg').classList.contains('open'));
  check('lgg existing member sends immediately', !!H.msgWithText('no prompt needed'));
  check('lgg existing member keeps the same code', H.ctx.UserCode.code() === '1NTP');

  // ---- (h) the setup never mints a new code/device id ------------
  const I = makeMember();
  await I.drain();
  const codeI = I.ctx.UserCode.code(), seqI = I.ctx.UserCode.seq(), idI = I.ctx.myId;
  I.ctx.sendMessage({ type: 'text', text: 'keep my id' });
  I.app.tick(1100); await I.drain();
  I.ctx.$('setupName').value = 'SameId';
  I.ctx.$('setupPass').value = PW;
  I.ctx.$('setupForm').dispatch('submit', { preventDefault: function() {} });
  await I.waitFor(() => !I.ctx.$('setupSheetBg').classList.contains('open'));   /* the sheet closes only after the async hash + save */
  I.app.tick(1100); await I.drain();
  I.app.tick(1100); await I.drain();
  check('lgh setup keeps the same device id', I.ctx.myId === idI);
  check('lgh setup keeps the same code', I.ctx.UserCode.code() === codeI);
  check('lgh setup keeps the same code sequence', I.ctx.UserCode.seq() === seqI);
  check('lgh setup keeps the same code in localStorage', String(I.app.ls('gc_user_code_v1') || '').includes(codeI));

  // ---- lock toggle in Settings ------------------------------------
  const J = makeMember({ seedLocalStorage: { gc_display_name: 'ToggleUser', gc_uid: 'u_toggle1', gc_user_code_v1: JSON.stringify({ seq: 1, code: '1NTP', provisional: false }), gc_pw_hash: sha256Hex('u_toggle1:pw-1') } });
  await J.drain();
  J.ctx.renderSettings();
  check('lgj lock toggle starts off by default', String(J.ctx.$('settingsIdLockBtn').textContent || '') === 'Off');
  J.ctx.$('settingsIdLockBtn').dispatch('click');
  await J.drain();
  check('lgj lock toggle turns the lock on', J.app.ls('gc_id_lock') === '1' && String(J.ctx.$('settingsIdLockBtn').textContent || '') === 'On');
  J.ctx.$('settingsIdLockBtn').dispatch('click');
  await J.drain();
  check('lgj lock toggle turns the lock back off', J.app.ls('gc_id_lock') === '0' && String(J.ctx.$('settingsIdLockBtn').textContent || '') === 'Off');
}

main().then(() => {
  console.log('LOGIN SUITE: ' + pass + ' passed, ' + fail + ' failed');
  if (fail) { console.log('FAILURES: ' + failures.join(' | ')); process.exit(1); }
}).catch((e) => { console.error(e); process.exit(1); });

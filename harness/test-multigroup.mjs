// Multi-group suite for ~/workspace/global-chat/index.html
// Covers: code encoding/permutation + rude-word skip, counter fallback
// + upgrade path, flag detection fallback chain, multi-group room
// isolation, profile auto-creation, member search, diagnostics.
// Run with: node test-multigroup.mjs
import { loadApp } from './harness.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let pass = 0, fail = 0;
const failures = [];
function check(name, cond) {
  if (cond) { pass++; }
  else { fail++; failures.push(name); console.log('FAIL: ' + name); }
}

function textMsg(ctx, id, text, fromId, over = {}) {
  return {
    type: 'text', v: 1, id, fromId, name: fromId === ctx.myId ? ctx.myName : 'PeerOne',
    ts: ctx.Date.now(), text, ...over,
  };
}
/* A fetch stub that answers JSON. `routes` maps a URL substring to a
   value (object → {ok:true, json}), an Error (reject), or a response
   object used as-is. Calls are recorded on stub.calls. */
function jsonFetch(routes) {
  const calls = [];
  const stub = async (url) => {
    calls.push(String(url));
    for (const [sub, val] of Object.entries(routes)) {
      if (String(url).includes(sub)) {
        if (val instanceof Error) throw val;
        if (val && typeof val === 'object' && ('ok' in val || 'status' in val)) return val;
        return { ok: true, status: 200, json: async () => val };
      }
    }
    throw new Error('no route for ' + url);
  };
  stub.calls = calls;
  return stub;
}
/* A fetch stub that answers a queue of values in order (for the
   counter: first a rude seq, then a clean one). */
function queueFetch(values) {
  const calls = [];
  let i = 0;
  const stub = async (url) => {
    calls.push(String(url));
    const v = values[Math.min(i++, values.length - 1)];
    if (v instanceof Error) throw v;
    return { ok: true, status: 200, json: async () => v };
  };
  stub.calls = calls;
  return stub;
}

async function main() {
  // ------------------------------------------------ code encoding / permutation
  const app = loadApp();
  const ctx = app.ctx;

  check('c1 seq 1 maps to exactly "1NTP" (the user\'s example)', ctx.seqToCode(1) === '1NTP');
  check('c2 seq 2 is scrambled, not "0002"', ctx.seqToCode(2) !== '0002' && ctx.seqToCode(2).length === 4);
  let bijective = true;
  for (const n of [1, 2, 3, 42, 100, 1000, 50000, 123456, 1000000, 1679615]) {
    if (ctx.codeToSeq(ctx.seqToCode(n)) !== n) { bijective = false; break; }
  }
  check('c3 permutation is bijective (codeToSeq(seqToCode(n)) === n)', bijective);
  let allFour = true;
  for (let n = 1; n <= 500; n++) {
    const c = ctx.seqToCode(n);
    if (c.length !== 4 || !/^[0-9A-Z]{4}$/.test(c)) { allFour = false; break; }
  }
  check('c4 every code is exactly 4 chars from 0-9A-Z (seqs 1..500)', allFour);
  const first500 = new Set();
  for (let n = 1; n <= 500; n++) first500.add(ctx.seqToCode(n));
  check('c5 first 500 codes are all distinct', first500.size === 500);
  check('c6 seqToCode(1679615) is a valid last code', /^[0-9A-Z]{4}$/.test(ctx.seqToCode(1679615)));
  let threwLow = false, threwHigh = false;
  try { ctx.seqToCode(0); } catch (e) { threwLow = true; }
  try { ctx.seqToCode(1679616); } catch (e) { threwHigh = true; }
  check('c7 seqToCode throws out of range (0 and 1679616)', threwLow && threwHigh);
  check('c8 rude words are recognised, clean codes are not',
    ctx.isRudeCode('SHIT') && ctx.isRudeCode('FUCK') && !ctx.isRudeCode('1NTP') && !ctx.isRudeCode('ABCD'));
  /* C7 (2 Dec 2026): seq 1,214,832 maps to the all-zero code "0000"
     — in the issuable range, not a rude word, but it reads as a
     missing/unset code. It must be blocked in BOTH blocklists
     (client + counter worker), which must stay in sync. */
  check('c8b seq 1214832 maps to "0000" and the client blocklist rejects it',
    ctx.seqToCode(1214832) === '0000' && ctx.isRudeCode('0000'));
  check('c8c the counter worker blocklist also rejects "0000" (client + server in sync)', (() => {
    const workerSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'counter-worker', 'worker.js'), 'utf8');
    return workerSrc.includes("'0000'");
  })());

  // ------------------------------------------------ rude-word skip (counter)
  const rudeSeq = ctx.codeToSeq('SHIT');
  check('c9 "SHIT" maps to a real sequence number', Number.isInteger(rudeSeq) && rudeSeq >= 1 && rudeSeq <= 1679615);
  const rudeApp = loadApp();
  const rctx = rudeApp.ctx;
  rctx.COUNTER_URL = 'https://counter.test';
  const rudeFetch = queueFetch([{ seq: rudeSeq }, { seq: 42 }]);
  rctx.fetch = rudeFetch;
  await rctx.UserCode.requestFromCounter();
  await rudeApp.flush();
  check('c10 counter returning a rude seq first is skipped for the next seq',
    rudeFetch.calls.length === 2 && rctx.UserCode.code() === rctx.seqToCode(42) && !rctx.UserCode.isProvisional());

  // ------------------------------------------------ counter fallback + upgrade
  const fbApp = loadApp();
  const fctx = fbApp.ctx;
  check('f1 fresh device gets a provisional code with no counter configured',
    /^[0-9A-Z]{4}$/.test(fctx.UserCode.code()) && fctx.UserCode.isProvisional());
  check('f2 provisional code is stable across a reload of the same device', (() => {
    const code = fctx.UserCode.code();
    const again = loadApp({ seedLocalStorage: { gc_user_code_v1: fbApp.ls('gc_user_code_v1') } });
    return again.ctx.UserCode.code() === code;
  })());
  fctx.COUNTER_URL = 'https://counter.test';
  fctx.fetch = jsonFetch({ 'counter.test': { seq: 42 } });
  await fctx.UserCode.requestFromCounter();
  await fbApp.flush();
  check('f3 when the counter answers, the provisional code is replaced by the reserved one',
    fctx.UserCode.code() === fctx.seqToCode(42) && !fctx.UserCode.isProvisional());

  // Counter unreachable -> stays provisional, retry fires in the background.
  const rtApp = loadApp();
  const rtctx = rtApp.ctx;
  rtctx.COUNTER_URL = 'https://counter.test';
  let fetchCalls = 0;
  rtctx.fetch = async () => { fetchCalls++; if (fetchCalls === 1) throw new Error('offline'); return { ok: true, status: 200, json: async () => ({ seq: 7 }) }; };
  await rtctx.UserCode.requestFromCounter();
  await rtApp.flush();
  check('f4 counter failure keeps the provisional code (joining is never blocked)',
    rtctx.UserCode.isProvisional() && fetchCalls === 1);
  rtApp.tick(60000);   /* the background retry */
  await rtApp.flush();
  check('f5 the background retry upgrades the code once the counter answers',
    fetchCalls === 2 && rtctx.UserCode.code() === rtctx.seqToCode(7) && !rtctx.UserCode.isProvisional());

  // Counter exhausted (409) -> the provisional code stays, flagged.
  const exApp = loadApp();
  const ectx = exApp.ctx;
  ectx.COUNTER_URL = 'https://counter.test';
  ectx.fetch = async () => ({ ok: false, status: 409, json: async () => ({ error: 'exhausted' }) });
  await ectx.UserCode.requestFromCounter();
  await exApp.flush();
  check('f6 a 409 (counter exhausted) marks the code exhausted and keeps the provisional one',
    ectx.UserCode.isExhausted() && ectx.UserCode.isProvisional());

  // ------------------------------------------------ flag detection fallback chain
  const flagApp = loadApp();
  const flctx = flagApp.ctx;
  flctx.myCountry = ''; flctx.countryManual = false; flctx.countrySource = '';
  flctx.fetch = jsonFetch({ 'ipwho.is': { country_code: 'IN' }, 'ipapi.co': { country_code: 'DE' } });
  await flctx.detectCountry();
  await flagApp.flush();
  check('g1 ipwho.is success detects the country (in)', flctx.myCountry === 'in' && flctx.countrySource === 'ip');

  const flagApp2 = loadApp();
  const fl2 = flagApp2.ctx;
  fl2.myCountry = ''; fl2.countryManual = false; fl2.countrySource = '';
  fl2.fetch = jsonFetch({ 'ipwho.is': new Error('down'), 'ipapi.co': { country_code: 'DE' } });
  await fl2.detectCountry();
  await flagApp2.flush();
  check('g2 ipwho.is failing falls back to ipapi.co (de)', fl2.myCountry === 'de' && fl2.countrySource === 'ip');

  const flagApp3 = loadApp();
  const fl3 = flagApp3.ctx;
  fl3.myCountry = ''; fl3.countryManual = false; fl3.countrySource = '';
  fl3.fetch = jsonFetch({ 'ipwho.is': new Error('down'), 'ipapi.co': new Error('down') });
  fl3.Intl = { DateTimeFormat: function () { return { resolvedOptions: function () { return { timeZone: 'Asia/Kolkata' }; } }; } };
  await fl3.detectCountry();
  await flagApp3.flush();
  check('g3 both lookups failing falls back to the timezone map (Asia/Kolkata -> in)',
    fl3.myCountry === 'in' && fl3.countrySource === 'tz');

  const flagApp4 = loadApp();
  const fl4 = flagApp4.ctx;
  fl4.myCountry = ''; fl4.countryManual = false; fl4.countrySource = '';
  fl4.fetch = jsonFetch({ 'ipwho.is': new Error('down'), 'ipapi.co': new Error('down') });
  fl4.Intl = { DateTimeFormat: function () { return { resolvedOptions: function () { return { timeZone: 'Mars/Olympus' }; } }; } };
  await fl4.detectCountry();
  await flagApp4.flush();
  check('g4 an unknown timezone leaves the country unset (no wrong flag)', fl4.myCountry === '');

  check('g5 flags render as SVG pictures, never emoji',
    flctx.flagHtml('IN').includes('flags.svg#flag-in') && flctx.flagHtml('IN').includes('<svg') && !/[\u{1F1E6}-\u{1F1FF}]/u.test(flctx.flagHtml('IN')));
  check('g6 an unknown country code falls back to the globe symbol', flctx.flagHtml('ZZ').includes('flag-xx'));
  const noFetchApp = loadApp();
  const nfctx = noFetchApp.ctx;
  nfctx.myCountry = ''; nfctx.countryManual = false; nfctx.countrySource = '';
  let noFetchOk = false;
  try { await nfctx.detectCountry(); await noFetchApp.flush(); noFetchOk = typeof nfctx.myCountry === 'string'; } catch (e) { noFetchOk = false; }
  check('g7 no fetch at all still falls back to the timezone without throwing', noFetchOk);
  // The transparency line is static HTML (the harness does not parse the
  // page markup), so it is asserted against the source file.
  const htmlSrc = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.html'), 'utf8');
  check('g8 the profile sheet states the IP lookup is never stored',
    htmlSrc.includes('Your country flag is detected from your connection (IP lookup) — we never store your address.'));

  // ------------------------------------------------ profile auto-creation
  const profApp = loadApp();
  const pctx = profApp.ctx;
  const prof = pctx.Profiles.myProfile();
  check('p1 a profile exists on join with no manual setup',
    prof && prof.name === pctx.myName && prof.code === pctx.UserCode.code() && /^[0-9A-Z]{4}$/.test(prof.code));
  check('p2 the avatar is initials on a deterministic colour (no external service)',
    pctx.avatarHtml(pctx.myId, pctx.myName, '').includes('avatar') && pctx.avatarHtml(pctx.myId, 'Alice', '').includes('A'));
  check('p3 the same device always gets the same avatar colour', pctx.avatarColorFor('peer1') === pctx.avatarColorFor('peer1'));
  check('p4 memberInfo for myself carries code + country', (() => {
    const me = pctx.memberInfo(pctx.myId);
    return me.code === pctx.UserCode.code() && me.name === pctx.myName;
  })());

  // ------------------------------------------------ multi-group room isolation
  const msgA = textMsg(ctx, 'mA1', 'hello from A', 'peer1');
  const msgB = textMsg(ctx, 'mB1', 'hello from B', 'peer2');
  const grpApp = loadApp({ seedLocalStorage: { gc_msgs_v1: [msgA], 'gc_msgs_v1:gc-test200001': [msgB] } });
  const gctx = grpApp.ctx;
  check('r1 boot loads only the default room\'s history',
    gctx.messages.length === 1 && gctx.messages[0].id === 'mA1');
  check('r2 the default room keeps its tag', gctx.TOPIC_BASE === 'max-global-chat-v1');
  const switched = gctx.switchGroup('gc-test200001');
  check('r3 switching groups loads only the other room\'s history',
    switched && gctx.messages.length === 1 && gctx.messages[0].id === 'mB1');
  /* r4 (updated 2 Dec 2026, background subscription): the CURRENT
     room's filters all follow the new tag; the extra filters are
     background rooms (every #g value a room this device belongs
     to) and the DM inbox — never a foreign room. */
  check('r4 the Nostr filter follows the new room tag',
    (() => {
      const fs = gctx.nostrFilters();
      const chans = ['messages', 'meta', 'signal', 'keybundle', 'keydist', 'keyreq', 'pushsub', 'presence', 'reaction', 'edit', 'delete', 'vote', 'pin', 'rsvp', 'chunk', 'profile'];
      const mine = gctx.myRoomIds();
      if (!chans.every((c) => fs.some((f) => f['#c'][0] === c && f['#g'].length === 1 && f['#g'][0] === 'gc-test200001'))) return false;
      return fs.every((f) => (f['#g'].length === 1 && f['#g'][0] === 'gc-test200001') ||
        (f['#c'][0] === 'dmhello' && f['#g'][0].indexOf('dm-inbox-') === 0) ||
        f['#g'].every((g) => mine.includes(g)));
    })());
  check('r5 the MQTT topics follow the new room', gctx.TOPIC_BASE === 'gc-test200001' && String(gctx.MQTT_TOPICS[0]).includes('gc-test200001'));
  gctx.$('msgInput').value = 'sent in B'; gctx.sendText();
  const back = gctx.switchGroup('max-global-chat-v1');
  check('r6 switching back restores the first room\'s history (message from B is not there)',
    back && gctx.messages.length === 1 && gctx.messages[0].id === 'mA1');
  gctx.$('msgInput').value = 'sent in A'; gctx.sendText();
  gctx.switchGroup('gc-test200001');
  check('r7 a message sent in A never appears in B',
    !gctx.messages.some((m) => m.text === 'sent in A') && gctx.messages.some((m) => m.text === 'sent in B'));
  gctx.switchGroup('max-global-chat-v1');
  check('r8 the message sent in A survived the round trip (per-room storage)',
    gctx.messages.some((m) => m.text === 'sent in A'));

  // Create / join / leave.
  const newId = gctx.createGroup('Test Group', '');
  check('r9 createGroup switches to the new group with its name',
    /^gc-/.test(newId) && gctx.currentGroupId === newId && gctx.groupName === 'Test Group');
  check('r10 the default room cannot be left', gctx.leaveGroup('max-global-chat-v1') === false);
  check('r11 leaving a group returns to the default room and forgets it',
    gctx.leaveGroup(newId) === true && gctx.currentGroupId === 'max-global-chat-v1' && !gctx.readGroups().some((g) => g.id === newId));
  check('r12 joinGroupById rejects a bad id', gctx.joinGroupById('not a valid id!!') === false);
  check('r13 invite links carry the group id', gctx.inviteLinkFor('gc-abc123').includes('#g=gc-abc123') && !gctx.inviteLinkFor('max-global-chat-v1').includes('#g='));

  // Invite-link boot.
  const invApp = loadApp({ locationHash: '#g=gc-invite1234' });
  check('r14 booting with #g= in the URL opens that group', invApp.ctx.currentGroupId === 'gc-invite1234');

  // ------------------------------------------------ member search
  const memApp = loadApp();
  const mctx = memApp.ctx;
  mctx.addMessage(textMsg(mctx, 's1', 'hi', 'alice-id', { name: 'Alice', code: 'ABCD', country: 'IN' }));
  mctx.addMessage(textMsg(mctx, 's2', 'yo', 'bob-id', { name: 'Bob', code: 'WXYZ', country: 'DE' }));
  mctx.memberSearchQuery = '';
  mctx.renderMemberList();
  const allHtml = mctx.$('memberList').innerHTML;
  check('s1 the member directory lists recent participants with flag + code',
    allHtml.includes('Alice') && allHtml.includes('Bob') && allHtml.includes('flags.svg#flag-in') && allHtml.includes('ABCD'));
  mctx.memberSearchQuery = 'alice';
  mctx.renderMemberList();
  const aliceHtml = mctx.$('memberList').innerHTML;
  check('s2 searching by name finds Alice, not Bob', aliceHtml.includes('Alice') && !aliceHtml.includes('Bob'));
  mctx.memberSearchQuery = 'wxyz';
  mctx.renderMemberList();
  const codeHtml = mctx.$('memberList').innerHTML;
  check('s3 searching by code finds Bob, not Alice', codeHtml.includes('Bob') && !aliceHtml.includes('WXYZ') && codeHtml.includes('WXYZ') && !codeHtml.includes('Alice'));
  // The input listener drives the same search.
  const input = mctx.$('memberSearchInput');
  input.value = 'bob';
  input.dispatchEvent({ type: 'input' });
  check('s4 typing in the search box filters the directory',
    mctx.memberSearchQuery === 'bob' && mctx.$('memberList').innerHTML.includes('Bob'));

  // ------------------------------------------------ add members: invite via DM (Track C, Dec 2026)
  /* Stored history of one DM room (room-scoped key), for asserting
     the invite actually landed in the DM and nowhere else. */
  function dmHist(app, c, peerPub) {
    try { return JSON.parse(app.ls('gc_msgs_v1:' + c.dmRoomId(c.myNostrPub(), peerPub)) || '[]'); } catch (e) { return []; }
  }
  function countInvites(hist, gid) {
    return hist.filter((m) => m.type === 'text' && String(m.text || '').includes('#g=' + gid)).length;
  }
  const amApp = loadApp();
  const actx = amApp.ctx;
  const amGid = actx.createGroup('Add Members Test', '');
  actx.peers['peer-am-1'] = { name: 'Amy', lastSeen: actx.Date.now(), code: 'AMY1', country: 'in', photo: '' };
  actx.peers['peer-am-2'] = { name: 'Ben', lastSeen: actx.Date.now(), code: 'BEN2', country: 'de', photo: '' };
  const AM_PUB1 = 'aa'.repeat(32);
  const AM_PUB2 = 'bb'.repeat(32);
  actx.E2EE.noteMemberPub('peer-am-1', AM_PUB1);
  actx.E2EE.noteMemberPub('peer-am-2', AM_PUB2);
  actx.renderAddPeople();
  const apHtml = actx.$('addPeopleSection').innerHTML;
  check('am1 the Add members picker lists only people this device has seen, with a tick box each',
    apHtml.includes('Amy') && apHtml.includes('Ben') && !apHtml.includes('Zed') &&
    apHtml.includes('data-pick-pub="' + AM_PUB1 + '"') && apHtml.includes('data-pick-pub="' + AM_PUB2 + '"'));
  check('am2 the picker never lists me, and says plainly that joining is the invitee\'s choice',
    !apHtml.includes('data-pick-id="' + actx.myId + '"') && apHtml.includes('They have to tap the link to join'));
  const sent2 = actx.inviteMembersToGroup([{ peerId: 'peer-am-1', peerPub: AM_PUB1 }, { peerId: 'peer-am-2', peerPub: AM_PUB2 }], amGid);
  check('am3 inviting two people sends two invites and returns to the group',
    sent2 === 2 && actx.currentGroupId === amGid);
  check('am4 each invite is a DM message carrying the group name and the join link',
    (() => {
      const h1 = dmHist(amApp, actx, AM_PUB1), h2 = dmHist(amApp, actx, AM_PUB2);
      return h1.some((m) => String(m.text || '').includes('Add Members Test') && String(m.text || '').includes('#g=' + amGid)) &&
        h2.some((m) => String(m.text || '').includes('Add Members Test') && String(m.text || '').includes('#g=' + amGid));
    })());
  check('am5 the invite text never appears in the group itself',
    !actx.messages.some((m) => m.type === 'text' && String(m.text || '').includes('#g=' + amGid) && m.fromId === actx.myId));
  check('am6 the invited list records both people (this device only), with the name captured at invite time',
    actx.isInvited('peer-am-1', AM_PUB1, amGid) && actx.isInvited('peer-am-2', AM_PUB2, amGid) && actx.invitedList(amGid).length === 2 &&
    actx.invitedList(amGid).some((iv) => iv.peerPub === AM_PUB1 && iv.name === 'Amy'));
  actx.renderAddPeople();
  const apHtml2 = actx.$('addPeopleSection').innerHTML;
  check('am7 an invited person shows as Invited with a Re-invite button, not a tick box',
    apHtml2.includes('Invited ✓') && apHtml2.includes('data-reinvite-pub="' + AM_PUB1 + '"') && !apHtml2.includes('data-pick-pub="' + AM_PUB1 + '"'));
  check('am8 the invited list survives a reload of the same device',
    (() => {
      const again = loadApp({ seedLocalStorage: { ['gc_invited_v1:' + amGid]: amApp.ls('gc_invited_v1:' + amGid) } });
      return again.ctx.isInvited('peer-am-1', AM_PUB1, amGid) && again.ctx.invitedList(amGid).length === 2;
    })());
  const beforeDup = countInvites(dmHist(amApp, actx, AM_PUB1), amGid);
  const sentDup = actx.inviteMembersToGroup([{ peerId: 'peer-am-1', peerPub: AM_PUB1 }, { peerId: 'peer-am-2', peerPub: AM_PUB2 }], amGid);
  check('am9 inviting the same people again sends nothing (de-dupe, no duplicate invites)',
    sentDup === 0 && countInvites(dmHist(amApp, actx, AM_PUB1), amGid) === beforeDup);
  const reSent = actx.inviteMemberToGroup('peer-am-1', AM_PUB1, amGid);
  check('am10 Re-invite sends the invite again and opens the DM (the single-invite path is kept)',
    reSent === true && actx.currentGroupId === actx.dmRoomId(actx.myNostrPub(), AM_PUB1) &&
    countInvites(dmHist(amApp, actx, AM_PUB1), amGid) === beforeDup + 1);
  actx.switchGroup(amGid);
  actx.addMessage(textMsg(actx, 'am-j1', 'hi everyone', 'peer-am-1', { name: 'Amy', code: 'AMY1', country: 'in' }));
  check('am11 an invited member\'s first message in the group posts one "joined" note',
    actx.messages.some((m) => m.type === 'notice' && m.text === 'Amy joined the group'));
  actx.addMessage(textMsg(actx, 'am-j2', 'still here', 'peer-am-1', { name: 'Amy', code: 'AMY1', country: 'in' }));
  check('am12 a second message from the same member posts no second join note',
    actx.messages.filter((m) => m.type === 'notice' && m.text === 'Amy joined the group').length === 1);
  /* Already a member: chatted before the invite, so no note. */
  actx.addMessage(textMsg(actx, 'am-c0', 'i was already here', 'peer-am-3', { name: 'Carol', code: 'CAR3', country: 'fr', ts: actx.Date.now() - 60000 }));
  actx.peers['peer-am-3'] = { name: 'Carol', lastSeen: actx.Date.now(), code: 'CAR3', country: 'fr', photo: '' };
  const AM_PUB3 = 'cc'.repeat(32);
  actx.E2EE.noteMemberPub('peer-am-3', AM_PUB3);
  const sentCarol = actx.inviteMembersToGroup([{ peerId: 'peer-am-3', peerPub: AM_PUB3 }], amGid);
  actx.addMessage(textMsg(actx, 'am-c1', 'hello again', 'peer-am-3', { name: 'Carol', code: 'CAR3', country: 'fr' }));
  check('am13 inviting someone who already chatted in the group posts no join note when they speak',
    sentCarol === 1 && !actx.messages.some((m) => m.type === 'notice' && String(m.text || '').includes('Carol joined')));
  check('am14 an invite to an unknown key, or to myself, sends nothing',
    actx.sendGroupInvite('peer-nope', '', amGid) === false &&
    actx.inviteMembersToGroup([{ peerId: 'peer-nope', peerPub: '' }], amGid) === 0 &&
    actx.sendGroupInvite(actx.myId, actx.myNostrPub(), amGid) === false);
  check('am15 leaving the group forgets its invited list',
    actx.leaveGroup(amGid) === true && amApp.ls('gc_invited_v1:' + amGid) === undefined);
  /* The Send button reads the ticked boxes from the DOM. */
  const uiApp = loadApp();
  const uctx = uiApp.ctx;
  const uiGid = uctx.createGroup('Picker UI Test', '');
  uctx.peers['peer-ui-1'] = { name: 'Uma', lastSeen: uctx.Date.now(), code: 'UMA1', country: 'in', photo: '' };
  const UI_PUB = 'ee'.repeat(32);
  uctx.E2EE.noteMemberPub('peer-ui-1', UI_PUB);
  uctx.renderAddPeople();
  const uiBoxes = uctx.$('apMemberList').querySelectorAll('input[data-pick-pub]');
  check('am16 the picker renders a tick box per person with a known chat link',
    uiBoxes.length === 1 && uiBoxes[0].getAttribute('data-pick-pub') === UI_PUB);
  uiBoxes[0].checked = true;
  uctx.$('addPeopleSection').dispatch('click', { target: uctx.$('apSendBtn') });
  check('am17 ticking a person and tapping Send invites them (button wiring)',
    uctx.isInvited('peer-ui-1', UI_PUB, uiGid) && countInvites(dmHist(uiApp, uctx, UI_PUB), uiGid) === 1);

  // ------------------------------------------------ add members: DM-only contacts (Dec 2026)
  /* Live 3 Dec 2026: the picker was empty in a fresh group even
     though the device had three live DM threads — seenMembers()
     only looks at this room's presence/messages, so DM-only peers
     were invisible. The picker now merges the DM registry. */
  const dmApp = loadApp();
  const dpctx = dmApp.ctx;
  const dmGid = dpctx.createGroup('DM Picker Test', '');
  const DM_PUB = 'dd'.repeat(32);
  const DM_PUB2 = 'de'.repeat(32);
  dpctx.ensureDM(DM_PUB);
  const dmEnt = dpctx.dmEntry(DM_PUB);
  dmEnt.name = 'Dana'; dmEnt.code = 'DAN4'; dmEnt.country = 'in';
  dpctx.ensureDM(DM_PUB2);
  const dmEnt2 = dpctx.dmEntry(DM_PUB2);
  dmEnt2.name = 'Eli'; dmEnt2.code = 'ELI5'; dmEnt2.country = 'de';
  dpctx.renderAddPeople();
  const dmHtml = dpctx.$('addPeopleSection').innerHTML;
  check('am18 a peer known only via a DM (never seen in any group) appears in the picker with a tick box',
    dmHtml.includes('Dana') && dmHtml.includes('DAN4') && dmHtml.includes('data-pick-pub="' + DM_PUB + '"') &&
    dmHtml.includes('Eli') && !dmHtml.includes('No one seen yet'));
  const dmBoxes = dpctx.$('apMemberList').querySelectorAll('input[data-pick-pub]');
  check('am19 the DM-only peers each get exactly one tick box (no duplicates from the DM merge)',
    dmBoxes.length === 2);
  let danaBox = null;
  for (let i = 0; i < dmBoxes.length; i++) { if (dmBoxes[i].getAttribute('data-pick-pub') === DM_PUB) danaBox = dmBoxes[i]; }
  if (danaBox) danaBox.checked = true;
  dpctx.$('addPeopleSection').dispatch('click', { target: dpctx.$('apSendBtn') });
  check('am20 ticking a DM-only peer and tapping Send invites them, and the stored invite keeps their name',
    danaBox !== null && dpctx.isInvited('', DM_PUB, dmGid) && countInvites(dmHist(dmApp, dpctx, DM_PUB), dmGid) === 1 &&
    dpctx.invitedList(dmGid).some((iv) => iv.peerPub === DM_PUB && iv.name === 'Dana'));
  /* The same peer seen in the group too (presence + pub mapping)
     is still listed exactly once — the DM merge dedupes. */
  dpctx.peers['peer-eli'] = { name: 'Eli', lastSeen: dpctx.Date.now(), code: 'ELI5', country: 'de', photo: '' };
  dpctx.E2EE.noteMemberPub('peer-eli', DM_PUB2);
  dpctx.renderAddPeople();
  const dmHtml2 = dpctx.$('addPeopleSection').innerHTML;
  check('am21 a peer seen both in the group and in a DM is listed once, not twice',
    (dmHtml2.match(new RegExp('data-pick-pub="' + DM_PUB2 + '"', 'g')) || []).length === 1);
  /* A DM peer who is already a member of this group (a bundle
     holder here) is not offered an invite. The membership set is
     stubbed through the same E2EE.members() seam the picker reads. */
  const memApp2 = loadApp();
  const xctx = memApp2.ctx;
  const xGid = xctx.createGroup('Member Exclusion Test', '');
  const X_PUB = 'df'.repeat(32);
  xctx.ensureDM(X_PUB);
  const xEnt = xctx.dmEntry(X_PUB);
  xEnt.name = 'Fay'; xEnt.code = 'FAY6'; xEnt.country = 'fr';
  const realMembers = xctx.E2EE.members;
  xctx.E2EE.members = function () { const o = {}; o[X_PUB] = { lastSeen: 1 }; return o; };
  xctx.renderAddPeople();
  const xHtml = xctx.$('addPeopleSection').innerHTML;
  check('am22 a DM peer who is already a member of this group is not offered an invite',
    !xHtml.includes('Fay') && !xHtml.includes('data-pick-pub="' + X_PUB + '"') && xHtml.includes('No one seen yet'));
  xctx.E2EE.members = realMembers;

  // ------------------------------------------------ diagnostics
  const dgApp = loadApp();
  const dctx = dgApp.ctx;
  dctx.Diag.noteRx({ type: 'text', text: 'x'.repeat(100) });
  dctx.Diag.noteTx({});
  const snap = dctx.Diag.snapshot();
  check('d1 diagnostics count received/sent traffic and estimate fan-out',
    snap.rx === 1 && snap.tx === 1 && snap.perSec > 0 && snap.avg > 100 && typeof snap.fanoutKBs === 'number' && snap.store >= 0);
  dctx.renderDiag();
  check('d2 the diagnostics view renders in Group info',
    dctx.$('diagSection').innerHTML.includes('Members seen') && dctx.$('diagSection').innerHTML.includes('1,500'));

  console.log(`\n${pass} passed, ${fail} failed (of ${pass + fail})`);
  if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log(' - ' + f)); }
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(2); });

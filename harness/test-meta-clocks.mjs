// Meta-clock suite for ~/workspace/global-chat/index.html
// Covers the 2 Dec 2026 vanishing-logo fix: the group name/logo now
// ride their OWN per-field clocks (nameTs / logoTs) in the group
// meta, mirroring the timer (disappearTs), admin list (adminsTs),
// status (statusTs) and wallpaper (wallpaperTs) discipline.
//
// The bug: name/logo used to ride the whole-meta ts alone, so ANY
// publish with a fresh whole-meta ts — a stale device, a slow
// backfill, the 24h E2EE epoch rotation, a VAPID mint, any settings
// change — carried its stale local name/logo and every client
// accepted it, wiping a logo set minutes earlier room-wide.
// Run with: node test-meta-clocks.mjs
import { loadApp } from './harness.mjs';

let pass = 0, fail = 0;
const failures = [];
function check(name, cond) {
  if (cond) { pass++; }
  else { fail++; failures.push(name); console.log('FAIL: ' + name); }
}

const LOGO_NEW = 'data:image/png;base64,NEWLOGO';
const LOGO_NEWER = 'data:image/png;base64,NEWERLOGO';
const LOGO_OLD = 'data:image/png;base64,OLDLOGO';

/* A room that already knows a fresh logo + name, as a client does
   minutes after the user set them. */
function liveRoom() {
  const app = loadApp();
  const ctx = app.ctx;
  ctx.groupName = 'X';
  ctx.groupLogo = LOGO_NEW;
  ctx.lastNameTs = 1000;
  ctx.lastLogoTs = 1000;
  ctx.lastMetaTs = 1000;
  return { app, ctx };
}

/* Capture what publishMeta/republishMeta actually send, like the
   E2EE suite does. */
function captureTransports(ctx) {
  const out = [];
  ctx.publish = (topic, obj) => { out.push({ via: 'mqtt', topic, obj }); return true; };
  ctx.nostrPublish = (chan, obj) => { out.push({ via: 'nostr', chan, obj }); return Promise.resolve(true); };
  return out;
}

async function main() {
  // ------------------------------------------------ logo: stale publish must not wipe
  {
    const { ctx } = liveRoom();
    /* A stale client publishes with a FRESH whole-meta ts (it just
       rotated its E2EE epoch / changed a setting) but its logoTs is
       from before the logo change, carrying the old logo (''). */
    ctx.applyMeta({ name: 'X', logo: '', ts: 2000, nameTs: 900, logoTs: 900 });
    check('m1 stale publish (fresh whole-ts, old logoTs) does NOT wipe the newer logo',
      ctx.groupLogo === LOGO_NEW && ctx.lastLogoTs === 1000);
    check('m2 the same stale publish does NOT wipe the newer name either',
      ctx.groupName === 'X' && ctx.lastNameTs === 1000);
    check('m3 the whole-meta ts still advances on a newer meta (the "newest meta seen" marker)',
      ctx.lastMetaTs === 2000);
  }

  // ------------------------------------------------ logo: newer clock wins with older whole-ts
  {
    const { ctx } = liveRoom();
    /* A newer logo arrives bundled in a meta whose whole-meta ts is
       OLDER (re-delivered late, or published by a client whose clock
       lags): the per-field clock decides, not the whole-meta ts. */
    ctx.applyMeta({ name: 'X', logo: LOGO_NEWER, ts: 500, nameTs: 500, logoTs: 1500 });
    check('m4 a newer logoTs wins even when its whole-meta ts is older',
      ctx.groupLogo === LOGO_NEWER && ctx.lastLogoTs === 1500);
    check('m5 the older whole-meta ts does NOT move lastMetaTs backwards',
      ctx.lastMetaTs === 1000);
    check('m6 the same meta does NOT touch the name (its nameTs is older)',
      ctx.groupName === 'X' && ctx.lastNameTs === 1000);
  }

  // ------------------------------------------------ logo: removal propagates, stale copy cannot resurrect
  {
    const { ctx } = liveRoom();
    ctx.applyMeta({ name: 'X', logo: '', ts: 3000, nameTs: 3000, logoTs: 3000 });
    check('m7 a logo removal with a fresh logoTs clears room-wide',
      ctx.groupLogo === '' && ctx.lastLogoTs === 3000);
    /* A stale client that still has the old logo re-publishes with a
       FRESHER whole-meta ts — the classic wipe, now harmless. */
    ctx.applyMeta({ name: 'X', logo: LOGO_OLD, ts: 4000, nameTs: 4000, logoTs: 2500 });
    check('m8 a stale republish does NOT resurrect a removed logo',
      ctx.groupLogo === '' && ctx.lastLogoTs === 3000);
  }

  // ------------------------------------------------ name: same three cases
  {
    const { ctx } = liveRoom();
    ctx.groupName = 'Y';
    ctx.lastNameTs = 2000;
    ctx.lastMetaTs = 2000;
    ctx.lastLogoTs = 2000;
    ctx.applyMeta({ name: 'X', logo: LOGO_OLD, ts: 3000, nameTs: 1000, logoTs: 1000 });
    check('m9 stale publish (fresh whole-ts, old nameTs) does NOT wipe the newer name',
      ctx.groupName === 'Y' && ctx.lastNameTs === 2000);
    ctx.applyMeta({ name: 'Z', logo: '', ts: 1500, nameTs: 2500, logoTs: 1500 });
    check('m10 a newer nameTs wins even when its whole-meta ts is older',
      ctx.groupName === 'Z' && ctx.lastNameTs === 2500);
    check('m11 the same meta does NOT touch the logo (its logoTs is older)',
      ctx.groupLogo === LOGO_NEW && ctx.lastLogoTs === 2000);
    /* The rename sticks: a later stale republish carrying the old
       name with a fresh whole-meta ts cannot bring it back. */
    ctx.applyMeta({ name: 'Y', logo: LOGO_OLD, ts: 4000, nameTs: 2000, logoTs: 1500 });
    check('m12 a stale republish does NOT resurrect the old name after a rename',
      ctx.groupName === 'Z' && ctx.lastNameTs === 2500);
    check('m12b the same stale republish does NOT touch the logo either',
      ctx.groupLogo === LOGO_NEW && ctx.lastLogoTs === 2000);
  }

  // ------------------------------------------------ old clients: missing clocks fall back to whole-ts
  {
    const app = loadApp();
    const ctx = app.ctx;
    ctx.groupName = 'X';
    ctx.groupLogo = '';
    ctx.lastNameTs = 0;
    ctx.lastLogoTs = 0;
    ctx.lastMetaTs = 0;
    /* A meta from a client on the older build carries no nameTs /
       logoTs at all: the whole-object ts decides, as before. */
    ctx.applyMeta({ name: 'Old', logo: LOGO_OLD, ts: 500 });
    check('m13 a meta without clocks (older client) still applies by whole-meta ts',
      ctx.groupName === 'Old' && ctx.groupLogo === LOGO_OLD && ctx.lastNameTs === 500 && ctx.lastLogoTs === 500);
    ctx.applyMeta({ name: 'Older', logo: '', ts: 400 });
    check('m14 a stale meta without clocks still loses by whole-meta ts',
      ctx.groupName === 'Old' && ctx.groupLogo === LOGO_OLD);
  }

  // ------------------------------------------------ publishMeta / republishMeta carry the clocks
  {
    const { ctx } = liveRoom();
    const out = captureTransports(ctx);
    ctx.lastNameTs = 1200;
    ctx.lastLogoTs = 1500;
    ctx.publishMeta(true);
    const meta = out.find((o) => o.via === 'mqtt' && o.topic === ctx.T_META);
    check('m15 publishMeta carries nameTs/logoTs with the current values',
      !!meta && meta.obj.nameTs === 1200 && meta.obj.logoTs === 1500 &&
      meta.obj.name === 'X' && meta.obj.logo === LOGO_NEW);
    out.length = 0;
    ctx.republishMeta();
    const re = out.find((o) => o.via === 'mqtt' && o.topic === ctx.T_META);
    check('m16 republishMeta carries the same clocks with the ORIGINAL whole-meta ts',
      !!re && re.obj.nameTs === 1200 && re.obj.logoTs === 1500 && re.obj.ts === ctx.lastMetaTs);
  }

  // ------------------------------------------------ clocks persist across a restart
  {
    const { app, ctx } = liveRoom();
    ctx.lastNameTs = 1200;
    ctx.lastLogoTs = 1500;
    ctx.lastMetaTs = 1500;
    ctx.saveMetaLocal();
    const saved = JSON.parse(app.ls('gc_meta_v1'));
    check('m17 saveMetaLocal persists nameTs/logoTs',
      saved.nameTs === 1200 && saved.logoTs === 1500);
    const app2 = loadApp({ seedLocalStorage: { gc_meta_v1: app.ls('gc_meta_v1') } });
    check('m18 the clocks restore at boot from the saved meta',
      app2.ctx.lastNameTs === 1200 && app2.ctx.lastLogoTs === 1500 &&
      app2.ctx.groupName === 'X' && app2.ctx.groupLogo === LOGO_NEW);
    /* A pre-fix save has no clocks: they fall back to the meta ts. */
    const app3 = loadApp({ seedLocalStorage: { gc_meta_v1: JSON.stringify({ name: 'X', logo: LOGO_NEW, ts: 700, resetAt: 0, resetTs: 0 }) } });
    check('m19 a pre-fix save without clocks falls back to the saved meta ts',
      app3.ctx.lastNameTs === 700 && app3.ctx.lastLogoTs === 700);
  }

  // ------------------------------------------------ UI flows stamp a fresh clock only on change
  {
    const app = loadApp();
    const ctx = app.ctx;
    const out = captureTransports(ctx);
    ctx.groupName = 'X';
    ctx.groupLogo = LOGO_NEW;
    ctx.lastNameTs = 5000;
    ctx.lastLogoTs = 5000;
    /* Save with the SAME name: no re-stamp (the clock is the change
       time, not the save time). */
    ctx.document.getElementById('metaNameInput').value = 'X';
    ctx.document.getElementById('metaSaveBtn').click();
    check('m20 Save with an unchanged name does NOT re-stamp nameTs',
      ctx.lastNameTs === 5000);
    /* Save with a NEW name: fresh stamp, and the published meta
       carries it. */
    out.length = 0;
    ctx.document.getElementById('metaNameInput').value = 'Renamed';
    ctx.document.getElementById('metaSaveBtn').click();
    const meta = out.find((o) => o.via === 'mqtt' && o.topic === ctx.T_META);
    check('m21 Save with a new name stamps a fresh nameTs and publishes it',
      ctx.groupName === 'Renamed' && ctx.lastNameTs === ctx.Date.now() &&
      !!meta && meta.obj.name === 'Renamed' && meta.obj.nameTs === ctx.lastNameTs);
    /* Remove logo: fresh stamp (the removal is staged in the modal;
       Save publishes it — the button itself never publishes). */
    out.length = 0;
    ctx.document.getElementById('logoRemoveBtn').click();
    check('m22 Remove logo stamps a fresh logoTs (the clear propagates room-wide)',
      ctx.groupLogo === '' && ctx.lastLogoTs === ctx.Date.now());
    check('m23 Remove alone does NOT publish yet (Save does)',
      out.length === 0);
    ctx.document.getElementById('metaNameInput').value = 'Renamed';
    ctx.document.getElementById('metaSaveBtn').click();
    const meta2 = out.find((o) => o.via === 'mqtt' && o.topic === ctx.T_META);
    check('m24 Save after Remove publishes the empty logo + fresh clock',
      !!meta2 && meta2.obj.logo === '' && meta2.obj.logoTs === ctx.lastLogoTs);
    /* Remove again with no logo: no re-stamp. */
    ctx.lastLogoTs = 6000;
    ctx.document.getElementById('logoRemoveBtn').click();
    check('m25 Remove with no logo does NOT re-stamp logoTs',
      ctx.lastLogoTs === 6000);
  }

  // ------------------------------------------------ createGroup stamps fresh clocks
  {
    const app = loadApp();
    const ctx = app.ctx;
    const out = captureTransports(ctx);
    const id = ctx.createGroup('My Group', LOGO_NEW);
    check('m26 createGroup stamps fresh nameTs/logoTs for the creator\'s name/logo',
      ctx.groupName === 'My Group' && ctx.groupLogo === LOGO_NEW &&
      ctx.lastNameTs === ctx.Date.now() && ctx.lastLogoTs === ctx.Date.now());
    const meta = out.find((o) => o.via === 'mqtt' && o.topic === ctx.T_META);
    check('m27 the create announcement carries those clocks',
      !!meta && meta.obj.name === 'My Group' && meta.obj.logo === LOGO_NEW &&
      meta.obj.nameTs === ctx.lastNameTs && meta.obj.logoTs === ctx.lastLogoTs);
    check('m28 createGroup still returns the new group id', typeof id === 'string' && id.length > 0);
  }

  console.log(`\n${pass} passed, ${fail} failed (of ${pass + fail})`);
  if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log(' - ' + f)); }
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(2); });

// Layout-model scroll suite for ~/workspace/global-chat/index.html
// The stub DOM has no layout (no getBoundingClientRect, no real heights),
// so the app falls back to "first rendered message is the anchor" + raw
// scrollTop — which cannot see layout-dependent scroll defects. This file
// adds a minimal faithful layout model (heights per message kind,
// getBoundingClientRect, clamped scrollTop, async history.back() like a
// real browser) and runs the exact live sequence from 30 Nov 2026 through
// both close paths, plus the late scroll re-verify.
// Run with: node test-scroll-layout.mjs
import { loadApp, StubEl } from './harness.mjs';

let pass = 0, fail = 0;
const failures = [];
function check(name, cond) {
  if (cond) { pass++; }
  else { fail++; failures.push(name); console.log('FAIL: ' + name); }
}

// ---- layout model: heights per message kind (illustrative real magnitudes)
function heightOf(el) {
  if (!el || el.nodeType !== 1) return 0;
  if (el._hOverride != null) return el._hOverride;
  if (el.classList && el.classList.contains('day-chip')) return 28;
  if (el.classList && el.classList.contains('msg')) {
    if (el.querySelector('.poll-card')) return 190;              // poll, 2 options
    if (el.querySelector('video.hosted-video-el')) return 340;   // playing video + Loading + size + Download
    if (el.querySelector('.hosted-thumb-wrap')) return 260;      // thumbnail + Download
    if (el.querySelector('img.chat-img')) return 220;            // photo
    if (el.querySelector('video.chat-video')) return 300;        // inline video
    return 64;                                                    // text
  }
  return 0;
}
function contentTopOf(el, box) {
  let top = 0, n = el;
  while (n && n !== box) {
    const parent = n.parentNode;
    if (!parent) break;
    for (const sib of parent.children) {
      if (sib === n) break;
      top += heightOf(sib);
    }
    n = parent;
  }
  return top;
}
StubEl.prototype.getBoundingClientRect = function () {
  let n = this, box = null;
  while (n) {
    if (n.attributes && n.attributes.id === 'messages') { box = n; break; }
    n = n.parentNode;
  }
  if (!box) return { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 };
  if (this === box) {
    return { top: 0, left: 0, bottom: box.clientHeight, right: 100, width: 100, height: box.clientHeight };
  }
  const top = contentTopOf(this, box) - box.scrollTop;
  const h = heightOf(this);
  return { top, left: 0, bottom: top + h, right: 100, width: 100, height: h };
};

// ---- message helpers (copied from test-v2.mjs)
function hostedMsg(ctx, id, over = {}) {
  return {
    type: 'hosted-video', v: 1, id, fromId: 'peer1', name: 'PeerOne',
    ts: ctx.Date.now(), fileName: 'big-video.mp4', fileSize: 34506977, fileType: 'video/mp4',
    url: 'https://blossom.primal.net/' + 'a'.repeat(64) + '.mp4',
    thumb: 'data:image/jpeg;base64,AAAA', duration: 45, ...over,
  };
}
function textMsg(ctx, id, text, fromId = 'peer1') {
  return { type: 'text', v: 1, id, fromId, name: fromId === ctx.myId ? ctx.myName : 'PeerOne', ts: ctx.Date.now(), text };
}
function pollMsg(ctx, id, q) {
  return { type: 'poll', v: 1, id, fromId: 'peer1', name: 'PeerOne', ts: ctx.Date.now(), question: q, options: ['Yes', 'No'], allowMultiple: false, hideVoters: false };
}
function photoMsg(ctx, id) {
  return { type: 'image', v: 1, id, fromId: 'peer1', name: 'PeerOne', ts: ctx.Date.now(), data: 'data:image/png;base64,AAAA' };
}
function show(ctx, m) {
  ctx.messages.push(m);
  ctx.renderAll();
  return ctx.$('messages').querySelector('.msg[data-mid="' + m.id + '"]');
}
function bubble(ctx, id) { return ctx.$('messages').querySelector('.msg[data-mid="' + id + '"]'); }

// ---- per-app setup: async history.back() + box geometry
function setupApp(extraOpts = {}) {
  const app = loadApp({ withHistory: true, withSessionStorage: true, withWindowEvents: true, withDocumentEvents: true, ...extraOpts });
  const ctx = app.ctx;
  const box = ctx.$('messages');
  const hist = ctx.history;
  hist.back = function () {
    if (hist._stack.length > 1) {
      hist._stack.pop();
      hist.length = hist._stack.length;
      ctx.setTimeout(() => {
        ctx.dispatchEvent({ type: 'popstate', state: hist._stack[hist._stack.length - 1].state });
      }, 0);
    }
  };
  let st = 0;
  Object.defineProperty(box, 'scrollHeight', {
    get() { let s = 0; for (const c of box.children) s += heightOf(c); return s; },
    configurable: true,
  });
  Object.defineProperty(box, 'scrollTop', {
    get() { return Math.min(st, Math.max(0, box.scrollHeight - box.clientHeight)); },
    set(v) { st = Math.max(0, v); },
    configurable: true,
  });
  box.clientHeight = 800;
  return { app, ctx, box };
}
// Seed the live room: 55 texts, a photo, poll-1, poll-2, the hosted video, 13 texts.
function seed(ctx) {
  for (let i = 0; i < 55; i++) show(ctx, textMsg(ctx, 't' + i, 'text ' + i));
  show(ctx, photoMsg(ctx, 'photo-1'));
  show(ctx, pollMsg(ctx, 'poll-1', 'forward poll test?'));
  show(ctx, pollMsg(ctx, 'poll-2', 'forward poll test?'));
  show(ctx, hostedMsg(ctx, 'hv1'));
  for (let i = 55; i < 68; i++) show(ctx, textMsg(ctx, 't' + i, 'text ' + i));
}
// Scroll so poll-2 sits at the top of the viewport (offset 0), video below it.
function scrollToPoll2(app, ctx, box) {
  const p2top = bubble(ctx, 'poll-2').getBoundingClientRect().top + box.scrollTop;
  box.scrollTop = p2top;
  box.dispatch('scroll');
  app.tick(5); // flush the rAF-throttled atLatest listener
  return box.scrollTop;
}
function poll2Top(ctx) { const p = bubble(ctx, 'poll-2'); return p ? p.getBoundingClientRect().top : null; }

function main() {
  // ---- L1: player's back button, real geometry, async popstate (the live sequence)
  {
    const { app, ctx, box } = setupApp();
    seed(ctx);
    const pre = scrollToPoll2(app, ctx, box);
    check('L0 setup: poll-2 at the top, video below it, not at latest',
      poll2Top(ctx) === 0 && ctx.atLatest === false);
    bubble(ctx, 'hv1').querySelector('[data-play-hosted]').click(); bubble(ctx, 'hv1').querySelector('[data-expand-hosted]').click();
    check('L1a opening via tap does not move the scroll (real geometry)',
      box.scrollTop === pre && ctx.fsSavedScroll && ctx.fsSavedScroll.anchorId === 'poll-2' && ctx.fsSavedScroll.anchorOffset === 0);
    ctx.$('fsBack').click();
    check('L1b the player back button closes synchronously, before the popstate',
      ctx.fsOpen === false && ctx.fsEl === null);
    app.tick(5); // deferred popstate (swallowed)
    app.tick(5); app.tick(5); // the two rAF restores
    check('L1c closing via the player back button restores the exact anchor (real geometry)',
      box.scrollTop === pre && poll2Top(ctx) === 0);
    app.tick(300); // the 250 ms late re-verify
    check('L1d the late re-verify leaves an exact restore alone',
      box.scrollTop === pre && poll2Top(ctx) === 0);
  }

  // ---- L2: late re-verify corrects a late layout shift ABOVE the anchor
  {
    const { app, ctx, box } = setupApp();
    seed(ctx);
    const pre = scrollToPoll2(app, ctx, box);
    bubble(ctx, 'hv1').querySelector('[data-play-hosted]').click(); bubble(ctx, 'hv1').querySelector('[data-expand-hosted]').click();
    ctx.$('fsBack').click();
    app.tick(5); app.tick(5); app.tick(5);
    check('L2a restore is exact before the late shift', box.scrollTop === pre && poll2Top(ctx) === 0);
    // a photo above the anchor finishes loading late and grows by a poll height
    bubble(ctx, 'photo-1')._hOverride = 220 + 190;
    app.tick(300); // the 250 ms late re-verify fires
    check('L2b the late re-verify corrects a late growth above the anchor',
      box.scrollTop === pre + 190 && poll2Top(ctx) === 0);
  }
  {
    // ... and the shrink direction: the live symptom (anchor pushed above the viewport)
    const { app, ctx, box } = setupApp();
    seed(ctx);
    const pre = scrollToPoll2(app, ctx, box);
    bubble(ctx, 'hv1').querySelector('[data-play-hosted]').click(); bubble(ctx, 'hv1').querySelector('[data-expand-hosted]').click();
    ctx.$('fsBack').click();
    app.tick(5); app.tick(5); app.tick(5);
    check('L2c restore is exact before the late shrink', box.scrollTop === pre && poll2Top(ctx) === 0);
    // content above the anchor collapses late by a poll height (e.g. a video element torn down)
    bubble(ctx, 'photo-1')._hOverride = 220 - 190;
    app.tick(300);
    check('L2d the late re-verify corrects a late shrink above the anchor (the live symptom)',
      box.scrollTop === pre - 190 && poll2Top(ctx) === 0);
  }

  // ---- L3: late re-verify must not fight a user scroll (real geometry)
  {
    const { app, ctx, box } = setupApp();
    seed(ctx);
    const pre = scrollToPoll2(app, ctx, box);
    bubble(ctx, 'hv1').querySelector('[data-play-hosted]').click(); bubble(ctx, 'hv1').querySelector('[data-expand-hosted]').click();
    ctx.$('fsBack').click();
    app.tick(5); app.tick(5); app.tick(5);
    box.scrollTop = pre + 100; // the user scrolls after the close
    box.dispatch('scroll'); app.tick(5);
    app.tick(300);
    check('L3 the late re-verify never yanks a user scroll after close',
      box.scrollTop === pre + 100 && poll2Top(ctx) === -100);
  }

  // ---- L4: browser Back, real geometry (comparison path)
  {
    const { app, ctx, box } = setupApp();
    seed(ctx);
    const pre = scrollToPoll2(app, ctx, box);
    bubble(ctx, 'hv1').querySelector('[data-play-hosted]').click(); bubble(ctx, 'hv1').querySelector('[data-expand-hosted]').click();
    ctx.history.back();
    app.tick(5); app.tick(5); app.tick(5);
    check('L4 closing via browser Back restores the exact anchor (real geometry)',
      box.scrollTop === pre && poll2Top(ctx) === 0);
    app.tick(300);
    check('L4b the late re-verify leaves the browser-Back restore alone',
      box.scrollTop === pre && poll2Top(ctx) === 0);
  }

  // ---- K: keyboard open — the shell must occupy exactly the visible
  // viewport [offsetTop, offsetTop + vv.height], and the scroll-restore
  // must still land exactly when the shell height changes (1 Dec 2026).
  // The stub has no layout, so the #messages viewport is modelled as
  // the shell minus the header (~60px) and composer (~60px) — the
  // 120px is a model constant; what the checks prove is the app's
  // geometry (the CSS vars) and the restore exactness under a shrink.
  function setupKbApp() {
    const { app, ctx, box } = setupApp({ visualViewport: { height: 800, offsetTop: 0, scale: 1 }, innerHeight: 800 });
    return { app, ctx, box };
  }
  function setKeyboard(app, ctx, box, height, offsetTop) {
    app.visualViewport.height = height;
    app.visualViewport.offsetTop = offsetTop;
    app.visualViewport.dispatch('resize');
    app.tick(0);   /* flush the rAF-coalesced fit */
    box.clientHeight = Math.max(0, height - 120);
  }
  function shellBand(ctx) {
    const de = ctx.document.documentElement;
    const h = parseInt(de.style['--app-height'] || '0', 10);
    const top = parseInt(de.style['--vv-top'] || '0', 10);
    return { top, height: h, bottom: top + h };
  }
  {
    const { app, ctx, box } = setupKbApp();
    seed(ctx);
    const pre = scrollToPoll2(app, ctx, box);
    setKeyboard(app, ctx, box, 420, 60);
    const band = shellBand(ctx);
    check('K1 keyboard open: the shell occupies [offsetTop, offsetTop + vv.height] and kb-open is on',
      band.top === 60 && band.height === 420 && band.bottom === 480 &&
      ctx.document.documentElement.classList.contains('kb-open'));
    // the player close path while the keyboard is open must still
    // restore the exact anchor — the shell shrank, the list did not move
    bubble(ctx, 'hv1').querySelector('[data-play-hosted]').click(); bubble(ctx, 'hv1').querySelector('[data-expand-hosted]').click();
    ctx.$('fsBack').click();
    app.tick(5); app.tick(5); app.tick(5);
    check('K2 closing the player while the keyboard is open restores the exact anchor',
      box.scrollTop === pre && poll2Top(ctx) === 0);
    app.tick(300);
    check('K2b the late re-verify leaves the keyboard-open restore alone',
      box.scrollTop === pre && poll2Top(ctx) === 0);
  }
  {
    const { app, ctx, box } = setupKbApp();
    seed(ctx);
    const pre = scrollToPoll2(app, ctx, box);
    setKeyboard(app, ctx, box, 420, 60);
    check('K3a keyboard opening does not move the scroll',
      box.scrollTop === pre && poll2Top(ctx) === 0);
    setKeyboard(app, ctx, box, 800, 0);
    const band = shellBand(ctx);
    check('K3b keyboard closing restores the full shell and leaves the scroll exactly where it was',
      band.top === 0 && band.height === 800 && band.bottom === 800 &&
      !ctx.document.documentElement.classList.contains('kb-open') &&
      box.scrollTop === pre && poll2Top(ctx) === 0);
  }

  console.log(`\n${pass} passed, ${fail} failed (of ${pass + fail})`);
  if (fail) { console.log('Failures:\n - ' + failures.join('\n - ')); process.exitCode = 1; }
}
main();

// Navigation suite for ~/workspace/global-chat/index.html
// Proves the step-by-step back flow the user reported (2 Dec 2026):
// every screen and overlay is one history step; the in-app back
// arrow, the browser/Android back button, an overlay's Close /
// backdrop and Escape all unwind exactly one step; Forward restores
// the route just left; a cold deep link anchors a home entry below
// the chat so Back lands on home instead of leaving the site; a
// Back from any overlay never leaves the app on a dead screen.
// Run with: node test-navigation.mjs   (exit 0 = all checks pass)
import { loadApp } from './harness.mjs';

let pass = 0, fail = 0;
const failures = [];
function check(name, cond) {
  if (cond) { pass++; }
  else { fail++; failures.push(name); console.log('FAIL: ' + name); }
}
function navApp(extra = {}) {
  return loadApp({ withHistory: true, withWindowEvents: true, withDocumentEvents: true, ...extra });
}
const metaOpen = (ctx) => ctx.$('metaModalBg').classList.contains('open');
const pageActive = (ctx, id) => { const el = ctx.$(id); return !!el && el.classList.contains('active'); };
const overlay = (ctx) => (ctx.navLastRoute && ctx.navLastRoute.o) || null;
function openChat(ctx) {
  ctx.switchGroup('max-global-chat-v1');
  ctx.showChatView();
}

// ------------------------------------------------ full unwind: home → room → Group info → members → edit
{
  const app = navApp();
  const ctx = app.ctx;
  check('n1 boot lands on home with a single anchored entry',
    ctx.currentView === 'home' && ctx.history.length === 1 && overlay(ctx) === null);
  openChat(ctx);
  check('n2 opening a chat pushes one entry (browser back returns home)',
    ctx.currentView === 'chat' && ctx.history.length === 2);
  ctx.openMeta();
  check('n3 Group info pushes one entry and shows the info page',
    metaOpen(ctx) && pageActive(ctx, 'metaPageInfo') && !pageActive(ctx, 'metaPageMembers') &&
    ctx.history.length === 3 && overlay(ctx) === 'groupinfo');
  check('n3b the info page shows the live group name',
    ctx.$('infoNameText').textContent === ctx.groupName);
  ctx.openMeta('members');
  check('n4 the member list pushes one entry and shows the members page',
    metaOpen(ctx) && pageActive(ctx, 'metaPageMembers') && ctx.history.length === 4 && overlay(ctx) === 'members');
  ctx.openMeta('edit');
  check('n5 the edit screen pushes one entry and shows the edit page',
    metaOpen(ctx) && pageActive(ctx, 'metaPageEdit') && ctx.history.length === 5 && overlay(ctx) === 'edit');
  ctx.history.back();
  check('n6 Back from edit returns to the member list (one layer)',
    metaOpen(ctx) && pageActive(ctx, 'metaPageMembers') && overlay(ctx) === 'members');
  ctx.history.back();
  check('n7 Back from the member list returns to Group info (one layer)',
    metaOpen(ctx) && pageActive(ctx, 'metaPageInfo') && overlay(ctx) === 'groupinfo');
  ctx.history.back();
  check('n8 Back from Group info returns to the room (one layer)',
    !metaOpen(ctx) && ctx.currentView === 'chat' && overlay(ctx) === null);
  ctx.history.back();
  check('n9 Back from the room returns to the home list (one layer)',
    ctx.currentView === 'home' && ctx.history.length === 1);
  ctx.history.back();
  check('n10 a further Back on home does nothing (no dead screen)',
    ctx.currentView === 'home' && ctx.history.length === 1);
}

// ------------------------------------------------ mixed in-app arrow + browser Back
{
  const app = navApp();
  const ctx = app.ctx;
  openChat(ctx);
  ctx.openMeta();
  ctx.openMeta('members');
  ctx.$('metaMembersBackBtn').click();
  check('n11 the member list ‹ Back button returns to Group info',
    metaOpen(ctx) && pageActive(ctx, 'metaPageInfo') && overlay(ctx) === 'groupinfo');
  ctx.openMeta('edit');
  ctx.$('metaEditBackBtn').click();
  check('n12 the edit ‹ Back button returns to Group info',
    metaOpen(ctx) && pageActive(ctx, 'metaPageInfo') && overlay(ctx) === 'groupinfo');
  ctx.$('metaCloseBtn').click();
  check('n13 the Group info Close button returns to the room',
    !metaOpen(ctx) && ctx.currentView === 'chat');
  ctx.$('chatBackBtn').click();
  check('n14 the header back arrow returns to the home list',
    ctx.currentView === 'home' && ctx.history.length === 1);
}

// ------------------------------------------------ Forward restores the route just left
{
  const app = navApp();
  const ctx = app.ctx;
  openChat(ctx);
  ctx.openMeta();
  ctx.history.back();
  check('n15 Back from Group info closes it',
    !metaOpen(ctx) && ctx.currentView === 'chat');
  ctx.history.forward();
  check('n16 Forward restores Group info (same page, same route)',
    metaOpen(ctx) && pageActive(ctx, 'metaPageInfo') && overlay(ctx) === 'groupinfo');
  ctx.openMeta('members');
  ctx.history.back();
  ctx.history.forward();
  check('n17 Forward restores the member list',
    metaOpen(ctx) && pageActive(ctx, 'metaPageMembers') && overlay(ctx) === 'members');
}

// ------------------------------------------------ save-then-Back goes to the room, not the edit form
{
  const app = navApp();
  const ctx = app.ctx;
  openChat(ctx);
  ctx.openMeta();              /* Group info first, then Edit — the real flow */
  ctx.openMeta('edit');
  ctx.$('metaNameInput').value = 'Nav Test Name';
  ctx.$('metaSaveBtn').click();
  check('n18 saving in Edit lands on Group info (not the edit form)',
    metaOpen(ctx) && pageActive(ctx, 'metaPageInfo') && !pageActive(ctx, 'metaPageEdit') &&
    ctx.groupName === 'Nav Test Name');
  ctx.history.back();
  check('n19 Back from Group info after a save goes to the room, not back into the edit form',
    !metaOpen(ctx) && ctx.currentView === 'chat' && overlay(ctx) === null);
  ctx.openMeta();              /* Group info first, then Edit again — the real flow */
  ctx.openMeta('edit');
  ctx.$('metaCancelBtn').click();
  check('n20 Cancel in Edit also lands on Group info',
    metaOpen(ctx) && pageActive(ctx, 'metaPageInfo') && overlay(ctx) === 'groupinfo');
}

// ------------------------------------------------ cold deep-link entry + in-app back
{
  const app = loadApp({ withHistory: true, withWindowEvents: true, withDocumentEvents: true, locationHash: '#g=gc-abcdefghij' });
  const ctx = app.ctx;
  check('n21 a cold deep link opens the linked chat with a home entry underneath',
    ctx.currentView === 'chat' && ctx.currentGroupId === 'gc-abcdefghij' && ctx.history.length === 2);
  check('n22 the deep-link hash is untouched by navigation',
    String(ctx.location.hash) === '#g=gc-abcdefghij');
  ctx.goHome();
  check('n23 in-app back from a deep-linked chat lands on home, not out of the app',
    ctx.currentView === 'home' && ctx.history.length === 1);
  ctx.history.back();
  check('n24 a further Back on home stays on home',
    ctx.currentView === 'home');
}

// ------------------------------------------------ rapid double-tap Back lands cleanly
{
  const app = navApp();
  const ctx = app.ctx;
  openChat(ctx);
  ctx.openMeta();              /* Group info first, then the member list — the real flow */
  ctx.openMeta('members');
  ctx.history.back();
  ctx.history.back();
  check('n25 two rapid Back presses unwind two layers cleanly (members → info → room), no stuck overlay',
    !metaOpen(ctx) && ctx.currentView === 'chat' && overlay(ctx) === null);
  ctx.history.back();
  check('n26 a third Back lands on home',
    ctx.currentView === 'home' && ctx.history.length === 1);
}

// ------------------------------------------------ search is one step
{
  const app = navApp();
  const ctx = app.ctx;
  openChat(ctx);
  ctx.openSearch();
  check('n27 search pushes one entry',
    overlay(ctx) === 'search' && ctx.$('searchBar').classList.contains('open') && ctx.history.length === 3);
  ctx.history.back();
  check('n28 Back from search returns to the room with search closed',
    !ctx.$('searchBar').classList.contains('open') && ctx.currentView === 'chat' && overlay(ctx) === null);
}

// ------------------------------------------------ stacked overlays: name editor + theme on top of Group info
{
  const app = navApp();
  const ctx = app.ctx;
  openChat(ctx);
  ctx.openMeta();
  ctx.openMyName();
  check('n29 the name editor pushes on top of Group info',
    ctx.$('myNameModalBg').classList.contains('open') && overlay(ctx) === 'myname' && ctx.history.length === 4);
  ctx.history.back();
  check('n30 Back from the name editor returns to Group info (not the room)',
    metaOpen(ctx) && pageActive(ctx, 'metaPageInfo') && !ctx.$('myNameModalBg').classList.contains('open'));
  ctx.openThemeModal();
  check('n31 the theme picker pushes on top of Group info',
    ctx.$('themeModalBg').classList.contains('open') && overlay(ctx) === 'theme');
  ctx.history.back();
  check('n32 Back from the theme picker returns to Group info',
    metaOpen(ctx) && overlay(ctx) === 'groupinfo');
  ctx.openSavedList('pinned');
  check('n33 the pinned list pushes on top of Group info',
    ctx.$('savedModalBg').classList.contains('open') && overlay(ctx) === 'saved');
  ctx.history.back();
  check('n34 Back from the pinned list returns to Group info',
    metaOpen(ctx) && overlay(ctx) === 'groupinfo');
}

// ------------------------------------------------ Escape unwinds one step at a time
{
  const app = navApp();
  const ctx = app.ctx;
  openChat(ctx);
  ctx.openMeta();              /* Group info first, then the member list — the real flow */
  ctx.openMeta('members');
  ctx.dispatchEvent({ type: 'keydown', key: 'Escape' });
  check('n35 Escape from the member list returns to Group info',
    metaOpen(ctx) && pageActive(ctx, 'metaPageInfo'));
  ctx.dispatchEvent({ type: 'keydown', key: 'Escape' });
  check('n36 Escape from Group info returns to the room',
    !metaOpen(ctx) && ctx.currentView === 'chat');
  ctx.dispatchEvent({ type: 'keydown', key: 'Escape' });
  check('n37 Escape from the room returns to home',
    ctx.currentView === 'home');
  ctx.dispatchEvent({ type: 'keydown', key: 'Escape' });
  check('n38 Escape on home does nothing (never leaves the app root)',
    ctx.currentView === 'home' && ctx.history.length === 1);
}
{
  const app = navApp();
  const ctx = app.ctx;
  openChat(ctx);
  ctx.$('hdrMenuBtn').click();
  check('n39 the header menu opens', ctx.$('hdrMenu').classList.contains('open'));
  app.doc.dispatch('keydown', { key: 'Escape' });
  check('n40 Escape (document) closes the header menu without touching history',
    !ctx.$('hdrMenu').classList.contains('open') && ctx.currentView === 'chat' && ctx.history.length === 2);
}

// ------------------------------------------------ "All chats" leaves no stale entry below home
{
  const app = navApp();
  const ctx = app.ctx;
  openChat(ctx);
  ctx.$('hdrMenuBtn').click();
  ctx.$('hdrMenuGroups').click();
  check('n41 "All chats" returns to the home list',
    ctx.currentView === 'home' && ctx.history.length === 1);
  ctx.history.back();
  check('n42 a Back on home afterwards stays on home (no swallowed step)',
    ctx.currentView === 'home' && ctx.history.length === 1);
}

// ------------------------------------------------ leaving a group: no resurrection, no dead screen
{
  const app = navApp();
  const ctx = app.ctx;
  const id = ctx.createGroup('Nav Leave Test');
  ctx.showChatView();
  check('n43 creating a group opens it',
    ctx.currentView === 'chat' && ctx.currentGroupId === id);
  ctx.openMeta();
  ctx.$('metaLeaveBtn').click();
  check('n44 leaving from Group info lands on home and forgets the group',
    ctx.currentView === 'home' && !ctx.readGroups().some((g) => g.id === id) &&
    ctx.currentGroupId === 'max-global-chat-v1');
  ctx.history.back();
  check('n45 Back after leaving does not resurrect the group or show a dead screen',
    ctx.currentView === 'home' && !ctx.readGroups().some((g) => g.id === id));
}

// ------------------------------------------------ every overlay: Back never leaves a dead screen
{
  const app = navApp();
  const ctx = app.ctx;
  openChat(ctx);
  const cases = [
    ['groupinfo', () => ctx.openMeta(), () => !metaOpen(ctx) && ctx.currentView === 'chat'],
    ['members', () => ctx.openMeta('members'), () => !metaOpen(ctx) && ctx.currentView === 'chat'],
    ['edit', () => ctx.openMeta('edit'), () => !metaOpen(ctx) && ctx.currentView === 'chat'],
    ['search', () => ctx.openSearch(), () => !ctx.$('searchBar').classList.contains('open') && ctx.currentView === 'chat'],
    ['theme', () => ctx.openThemeModal(), () => !ctx.$('themeModalBg').classList.contains('open') && ctx.currentView === 'chat'],
    ['myname', () => ctx.openMyName(), () => !ctx.$('myNameModalBg').classList.contains('open') && ctx.currentView === 'chat'],
    ['saved', () => ctx.openSavedList('pinned'), () => !ctx.$('savedModalBg').classList.contains('open') && ctx.currentView === 'chat'],
    ['poll', () => ctx.openPollModal(), () => !ctx.$('pollModalBg').classList.contains('open') && ctx.currentView === 'chat'],
    ['event', () => ctx.openEventModal(null), () => !ctx.$('eventModalBg').classList.contains('open') && ctx.currentView === 'chat'],
    ['invite', () => ctx.openInvite(), () => !ctx.$('inviteModalBg').classList.contains('open') && ctx.currentView === 'chat'],
    ['install', () => ctx.showInstallSheet(), () => !ctx.$('installSheetBg').classList.contains('open') && ctx.currentView === 'chat'],
  ];
  for (const [id, open, expectAfterBack] of cases) {
    open();
    check('n46 opening ' + id + ' pushes one entry and shows it', overlay(ctx) === id);
    ctx.history.back();
    check('n47 Back from ' + id + ' lands on a live screen (no dead screen)',
      expectAfterBack() && overlay(ctx) !== id);
  }
  check('n48 after the whole sweep the app is back on the plain room',
    ctx.currentView === 'chat' && overlay(ctx) === null && !metaOpen(ctx));
}

// ------------------------------------------------ home modals: new chat + groups
{
  const app = navApp();
  const ctx = app.ctx;
  ctx.openNewChat();
  check('n49 the new-chat sheet pushes one entry on home',
    ctx.$('newChatModalBg').classList.contains('open') && overlay(ctx) === 'newchat' && ctx.history.length === 2);
  ctx.history.back();
  check('n50 Back from new chat returns to the home list',
    !ctx.$('newChatModalBg').classList.contains('open') && ctx.currentView === 'home');
  ctx.openGroups();
  check('n51 the groups sheet pushes one entry on home',
    ctx.$('groupsModalBg').classList.contains('open') && overlay(ctx) === 'groups');
  ctx.history.back();
  check('n52 Back from the groups sheet returns to the home list',
    !ctx.$('groupsModalBg').classList.contains('open') && ctx.currentView === 'home');
}

// ------------------------------------------------ no-history fallback: modals still open and close
{
  const app = loadApp({ withWindowEvents: true, withDocumentEvents: true });
  const ctx = app.ctx;
  ctx.switchGroup('max-global-chat-v1');
  ctx.showChatView();
  ctx.openMeta('members');
  check('n53 without history, the member list still opens',
    metaOpen(ctx) && pageActive(ctx, 'metaPageMembers'));
  ctx.closeMeta();
  check('n54 without history, closing the member list steps back to Group info (its parent)',
    metaOpen(ctx) && pageActive(ctx, 'metaPageInfo'));
  ctx.openSearch();
  ctx.closeSearch();
  check('n55 without history, search opens and closes',
    !ctx.$('searchBar').classList.contains('open') && ctx.currentView === 'chat');
  ctx.openMeta();
  ctx.openMyName();
  ctx.closeMyName();
  check('n56 without history, the name editor closes back to Group info',
    metaOpen(ctx) && pageActive(ctx, 'metaPageInfo'));
}

console.log(`\n${pass} passed, ${fail} failed (of ${pass + fail})`);
if (fail) { console.log('Failures:'); for (const f of failures) console.log(' - ' + f); process.exit(1); }

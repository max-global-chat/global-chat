#!/usr/bin/env node
/**
 * Share-preview auto-sync: detection (and, with --apply, regeneration).
 *
 * What it does
 *   1. Queries BOTH Nostr relays (wss://nos.lol, wss://relay.primal.net)
 *      for the latest group-meta event (kind 1, #g max-global-chat-v1,
 *      #c meta) and takes the one with the newest payload `ts` — the
 *      same rule the app's applyMeta() uses, so the two relays' copies
 *      can disagree and the newest still wins.
 *   2. Extracts the current group name + logo (small data URL or '').
 *   3. Compares against the watermark in
 *      workspace/goals/global-chat-group/hidden_files/preview-sync-state.json
 *      (the name + logo hash the published og-image.jpg was built from).
 *   4. With --apply and a real change: regenerates og-image.jpg with
 *      tools/regenerate-og-image.py, updates the og/twitter tags in
 *      index.html when the name changed, updates the harness checks that
 *      pin the preview strings, and writes a new watermark.
 *
 * It NEVER deploys anything. Deploying (upload to GitHub + curl check)
 * is the hourly cron's job, only after this script reports a change and
 * the harness is green.
 *
 * Exit codes: 0 = no change · 10 = changed (or changed + applied)
 *             1 = error (relay failure, no meta found, bad watermark,
 *                 regeneration/tag update failure). On error nothing is
 *                 written and nothing may be deployed.
 *
 * Test-only overrides (never set by the cron):
 *   PREVIEW_SYNC_TEST_META_JSON='{"name":"Y","logo":""}'  — skip relays
 *   PREVIEW_SYNC_ROOT=/tmp/sandbox                        — project root
 *   PREVIEW_SYNC_STATE_PATH=/tmp/sandbox/state.json       — watermark path
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SimplePool } from 'nostr-tools';

const RELAYS = ['wss://nos.lol', 'wss://relay.primal.net'];
const TOPIC = 'max-global-chat-v1';
const QUERY_TIMEOUT_MS = 20_000;
const EXIT_NO_CHANGE = 0;
const EXIT_CHANGED = 10;
const EXIT_ERROR = 1;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.PREVIEW_SYNC_ROOT || path.resolve(__dirname, '..');
const STATE_PATH = process.env.PREVIEW_SYNC_STATE_PATH ||
  path.resolve(ROOT, '..', 'goals', 'global-chat-group', 'hidden_files', 'preview-sync-state.json');
const INDEX_PATH = path.join(ROOT, 'index.html');
const OG_PATH = path.join(ROOT, 'og-image.jpg');
const HARNESS_PATH = path.join(ROOT, 'harness', 'test-v2.mjs');
const REGEN_SCRIPT = path.join(__dirname, 'regenerate-og-image.py');

const sha256hex = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const logoHashOf = (logo) => (logo ? sha256hex(logo) : 'none');

function fail(msg) {
  console.log(JSON.stringify({ result: 'error', error: msg }));
  process.exit(EXIT_ERROR);
}

function htmlEscape(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function regexEscape(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/* The harness's own JPEG-dimension reader, for the post-regeneration check. */
function jpegSize(buf) {
  let i = 2;
  while (i < buf.length - 1) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
    }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}

function parseMetaEvent(ev) {
  let data;
  try { data = JSON.parse(ev.content); } catch { return null; }
  if (!data || typeof data !== 'object') return null;
  if (typeof data.name !== 'string') return null;
  const ts = (typeof data.ts === 'number' && isFinite(data.ts))
    ? data.ts : (ev.created_at || 0) * 1000;
  return { name: data.name.trim(), logo: (typeof data.logo === 'string') ? data.logo : '', ts };
}

async function queryRelay(pool, url) {
  const filter = { kinds: [1], '#g': [TOPIC], '#c': ['meta'], limit: 5 };
  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('timeout after ' + QUERY_TIMEOUT_MS + 'ms')), QUERY_TIMEOUT_MS));
  const events = await Promise.race([pool.querySync([url], filter, { maxWait: 12000 }), timeout]);
  let best = null;
  for (const ev of events || []) {
    const m = parseMetaEvent(ev);
    if (m && (!best || m.ts > best.ts)) best = { ...m, eventId: ev.id };
  }
  return { url, events: (events || []).length, best };
}

async function fetchLiveMeta() {
  const testJson = process.env.PREVIEW_SYNC_TEST_META_JSON;
  if (testJson) {
    const data = JSON.parse(testJson);
    return {
      meta: { name: (data.name || '').trim(), logo: data.logo || '', ts: 0 },
      perRelay: [{ url: 'test-override', events: 1, best: { name: data.name, ts: 0 } }],
    };
  }
  const pool = new SimplePool();
  try {
    const results = await Promise.allSettled(RELAYS.map((url) => queryRelay(pool, url)));
    const perRelay = results.map((r, i) => (r.status === 'fulfilled'
      ? r.value : { url: RELAYS[i], events: 0, best: null, error: String(r.reason?.message || r.reason) }));
    const candidates = perRelay.map((r) => r.best).filter(Boolean);
    if (candidates.length === 0) {
      const detail = perRelay.map((r) => r.url + ': ' + (r.error || 'no meta events')).join('; ');
      fail('no usable group-meta event from either relay (' + detail + ')');
    }
    candidates.sort((a, b) => b.ts - a.ts);
    return { meta: candidates[0], perRelay };
  } finally {
    pool.close(RELAYS);
  }
}

function readWatermark() {
  let raw;
  try { raw = fs.readFileSync(STATE_PATH, 'utf8'); } catch { fail('watermark not found: ' + STATE_PATH); }
  let state;
  try { state = JSON.parse(raw); } catch { fail('watermark is not valid JSON: ' + STATE_PATH); }
  if (typeof state.name !== 'string' || typeof state.logoHash !== 'string') {
    fail('watermark is missing name/logoHash: ' + STATE_PATH);
  }
  return state;
}

function execFileAsync(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 120_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || stdout || err.message).trim()));
      else resolve(stdout);
    });
  });
}

function replaceAllOrFail(text, oldFragment, newFragment, expected, label) {
  const count = text.split(oldFragment).length - 1;
  if (count !== expected) {
    throw new Error(`harness/index update: expected ${expected} occurrence(s) of ${label}, found ${count}`);
  }
  return text.split(oldFragment).join(newFragment);
}

async function applyChange(meta, state) {
  const oldName = state.name;
  const newName = meta.name || 'Global Chat';
  const nameChanged = newName !== oldName;
  const logoChanged = logoHashOf(meta.logo) !== state.logoHash;

  // 1. Regenerate the image into a temp file first; nothing is written
  //    to the project until every step below has succeeded.
  const tmpDir = fs.mkdtempSync(path.join(ROOT, '.preview-sync-'));
  const tmpOg = path.join(tmpDir, 'og-image.jpg');
  let logoPath = null;
  try {
    if (meta.logo) {
      const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(meta.logo);
      if (!m) throw new Error('group logo is not a base64 image data URL');
      const ext = m[1].split('/')[1].replace('jpeg', 'jpg');
      logoPath = path.join(tmpDir, 'logo.' + ext);
      fs.writeFileSync(logoPath, Buffer.from(m[2], 'base64'));
    }
    const regenArgs = ['--name', newName, '--out', tmpOg];
    if (logoPath) regenArgs.push('--logo', logoPath);
    const out = await execFileAsync('python3', [REGEN_SCRIPT, ...regenArgs]);
    const ogBuf = fs.readFileSync(tmpOg);
    const dims = jpegSize(ogBuf);
    if (!dims || dims.w !== 1200 || dims.h !== 630) throw new Error('regenerated og-image.jpg is not 1200x630');
    if (ogBuf.length >= 300 * 1024) throw new Error('regenerated og-image.jpg is over 300 KB');
    const ogSha = createHash('sha256').update(ogBuf).digest('hex');
    const regenLine = (out || '').trim();

    // 2. Prepare the new index.html (only the name changes the tags).
    let newIndex = null;
    if (nameChanged) {
      newIndex = fs.readFileSync(INDEX_PATH, 'utf8');
      const esc = htmlEscape(newName);
      const desc = 'Join the ' + newName + ' group — open in your browser, no account needed.';
      const tagReplacements = [
        [`<meta property="og:site_name" content="${htmlEscape(oldName)}">`, `<meta property="og:site_name" content="${esc}">`],
        [`<meta property="og:title" content="${htmlEscape(oldName)}">`, `<meta property="og:title" content="${esc}">`],
        [`<meta property="og:description" content="Join the ${htmlEscape(oldName)} group — open in your browser, no account needed.">`, `<meta property="og:description" content="${htmlEscape(desc)}">`],
        [`<meta property="og:image:alt" content="${htmlEscape(oldName)}">`, `<meta property="og:image:alt" content="${esc}">`],
        [`<meta name="twitter:title" content="${htmlEscape(oldName)}">`, `<meta name="twitter:title" content="${esc}">`],
        [`<meta name="twitter:description" content="Join the ${htmlEscape(oldName)} group — open in your browser, no account needed.">`, `<meta name="twitter:description" content="${htmlEscape(desc)}">`],
      ];
      for (const [oldF, newF] of tagReplacements) {
        newIndex = replaceAllOrFail(newIndex, oldF, newF, 1, oldF.slice(0, 60));
      }
    }

    // 3. Prepare the new harness file (the checks that pin the preview strings).
    let newHarness = null;
    if (nameChanged) {
      newHarness = fs.readFileSync(HARNESS_PATH, 'utf8');
      const oldEsc = regexEscape(oldName);
      const newEsc = regexEscape(newName);
      newHarness = replaceAllOrFail(newHarness,
        `<meta property="og:site_name" content="${oldEsc}">`,
        `<meta property="og:site_name" content="${newEsc}">`, 2, 'og:site_name (pwa-h5 + dom5)');
      newHarness = replaceAllOrFail(newHarness,
        `<meta property="og:title" content="${oldEsc}">`,
        `<meta property="og:title" content="${newEsc}">`, 2, 'og:title (pwa-h5 + dom5)');
      newHarness = replaceAllOrFail(newHarness,
        `<meta property="og:image:alt" content="${oldEsc}">`,
        `<meta property="og:image:alt" content="${newEsc}">`, 1, 'pwa-h5 og:image:alt');
      newHarness = replaceAllOrFail(newHarness,
        `<meta name="twitter:title" content="${oldEsc}">`,
        `<meta name="twitter:title" content="${newEsc}">`, 1, 'pwa-h6 twitter:title');
      newHarness = replaceAllOrFail(newHarness,
        `Join the ${oldEsc} group — open in your browser, no account needed\\.`,
        `Join the ${newEsc} group — open in your browser, no account needed\\.`, 3, 'og/twitter descriptions');
      newHarness = replaceAllOrFail(newHarness,
        `are the group name "${oldName}"`,
        `are the group name "${newName}"`, 1, 'dom5 check title');
    }

    // 4. All steps verified — write everything, watermark last.
    fs.copyFileSync(tmpOg, OG_PATH);
    if (newIndex !== null) fs.writeFileSync(INDEX_PATH, newIndex);
    if (newHarness !== null) fs.writeFileSync(HARNESS_PATH, newHarness);
    const newState = {
      name: newName,
      logoHash: logoHashOf(meta.logo),
      logoBytes: meta.logo ? meta.logo.length : 0,
      ogImageSha256: ogSha,
      updatedAt: new Date().toISOString(),
      source: 'preview-sync --apply (meta ts ' + (meta.ts || 'n/a') + ')',
    };
    fs.writeFileSync(STATE_PATH, JSON.stringify(newState, null, 2) + '\n');
    return { newState, regenLine, nameChanged, logoChanged };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const apply = process.argv.includes('--apply');
  const { meta, perRelay } = await fetchLiveMeta();
  const state = readWatermark();
  const live = {
    name: meta.name || 'Global Chat',
    logoHash: logoHashOf(meta.logo),
    logoBytes: meta.logo ? meta.logo.length : 0,
    ts: meta.ts || 0,
  };
  const nameChanged = live.name !== state.name;
  const logoChanged = live.logoHash !== state.logoHash;
  const changed = nameChanged || logoChanged;

  const base = {
    live, watermark: { name: state.name, logoHash: state.logoHash },
    perRelay: perRelay.map((r) => ({
      relay: r.url,
      events: r.events,
      bestName: r.best?.name ?? null,
      bestTs: r.best?.ts ?? null,
      error: r.error || undefined,
    })),
  };

  if (!changed) {
    console.log('no change — group name is "' + live.name + '"' +
      (live.logoHash === 'none' ? ' with no custom logo' : ' with a custom logo') +
      '; published preview already matches.');
    console.log(JSON.stringify({ ...base, result: 'no-change' }));
    process.exit(EXIT_NO_CHANGE);
  }

  console.log('changed — name: "' + state.name + '" → "' + live.name + '"' +
    (nameChanged ? '' : ' (unchanged)') + '; logo: ' +
    (logoChanged ? state.logoHash + ' → ' + live.logoHash : 'unchanged'));
  if (!apply) {
    console.log(JSON.stringify({ ...base, result: 'changed', nameChanged, logoChanged }));
    process.exit(EXIT_CHANGED);
  }

  try {
    const applied = await applyChange(meta, state);
    console.log('applied — ' + applied.regenLine +
      (applied.nameChanged ? '; index.html tags + harness checks updated to "' + live.name + '"' : '; tags unchanged (logo-only change)'));
    console.log(JSON.stringify({ ...base, result: 'changed-applied', nameChanged, logoChanged, ogImageSha256: applied.newState.ogImageSha256 }));
    process.exit(EXIT_CHANGED);
  } catch (err) {
    fail('apply failed, nothing was deployed: ' + (err.message || err));
  }
}

main().catch((err) => fail(String(err?.message || err)));

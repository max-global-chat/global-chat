// build-flags.mjs — Build flags.svg (SVG sprite) + tools/flag-data/countries.js
// for the Global Chat app, from the `flag-icons` package (lipis/flag-icons, MIT).
//
//   node tools/build-flags.mjs [version]
//
//   - Downloads the flag-icons release tarball from the npm registry
//     (https://registry.npmjs.org/flag-icons), falling back to the GitHub
//     release tarball (https://github.com/lipis/flag-icons) if npm fails.
//   - Extracts it under /tmp (nothing is downloaded into the repo).
//   - Takes flags/4x3/<code>.svg for every ISO 3166-1 alpha-2 code listed
//     in the package's country.json (iso: true — 249 codes in v7.6.0),
//     wraps each in <symbol id="flag-<code>" viewBox="0 0 640 480"> and
//     writes flags.svg at the repo root, plus a fallback globe symbol
//     <symbol id="flag-xx"> for unknown / missing codes.
//   - Writes tools/flag-data/countries.js: `var COUNTRY_NAMES = {...}`
//     with the flag-icons English name for every code in the sprite.
//
//   The app renders a flag as:
//     <svg class="flag"><use href="flags.svg#flag-in"/></svg>
//
// NOTE on width/height: the source files carry NO width/height on their
// root <svg> (only xmlns/id/viewBox), and that root tag is discarded when
// the inner content is extracted — so there is nothing to strip there.
// width/height attributes on INNER elements (e.g. <use width="100%"
// height="100%"> used to mirror a group, <rect width="...">) are part of
// the flag artwork and MUST be kept; stripping them would break flags.
// This script therefore deliberately does not touch inner width/height.
//
// Flags are used under the MIT licence of flag-icons; see the attribution
// comment at the top of the generated flags.svg.
//
// Requires: node >= 18 (global fetch) and the `tar` command for extraction.
// No npm dependencies.
import { execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT_SVG = join(REPO_ROOT, 'flags.svg');
const OUT_DATA = join(REPO_ROOT, 'tools', 'flag-data', 'countries.js');
const VIEWBOX = '0 0 640 480';

// Simple globe for unknown / missing country codes (flag-xx).
const GLOBE_SYMBOL = [
  '<symbol id="flag-xx" viewBox="0 0 640 480">',
  '<rect width="640" height="480" fill="#e8eef4"/>',
  '<circle cx="320" cy="240" r="190" fill="#bcd6ea" stroke="#5b7a99" stroke-width="14"/>',
  '<ellipse cx="320" cy="240" rx="95" ry="190" fill="none" stroke="#5b7a99" stroke-width="10"/>',
  '<ellipse cx="320" cy="240" rx="165" ry="190" fill="none" stroke="#5b7a99" stroke-width="10"/>',
  '<path d="M130 240h380M145 150h350M145 330h350" fill="none" stroke="#5b7a99" stroke-width="10"/>',
  '</symbol>',
].join('\n');

async function fetchBuffer(url, redirects = 5) {
  const res = await fetch(url, { headers: { 'user-agent': 'global-chat build-flags' } });
  if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
    if (redirects === 0) throw new Error(`too many redirects fetching ${url}`);
    return fetchBuffer(new URL(res.headers.get('location'), url).href, redirects - 1);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

async function downloadTarball(version) {
  // Primary: npm registry tarball (from the package metadata, so the
  // version resolves the same way `npm install flag-icons` would).
  try {
    const meta = JSON.parse((await fetchBuffer('https://registry.npmjs.org/flag-icons')).toString('utf8'));
    const ver = version || meta['dist-tags'].latest;
    const tarball = meta.versions[ver].dist.tarball;
    console.log(`flag-icons ${ver} — downloading ${tarball}`);
    return { buf: await fetchBuffer(tarball), version: ver };
  } catch (err) {
    console.warn(`npm registry download failed (${err.message}); trying GitHub…`);
  }
  // Fallback: GitHub release tarball for the same version.
  const meta = JSON.parse((await fetchBuffer('https://registry.npmjs.org/flag-icons')).toString('utf8'));
  const ver = version || meta['dist-tags'].latest;
  const url = `https://github.com/lipis/flag-icons/archive/refs/tags/v${ver}.tar.gz`;
  console.log(`flag-icons ${ver} — downloading ${url}`);
  return { buf: await fetchBuffer(url), version: ver };
}

function findPackageDir(dir) {
  if (existsSync(join(dir, 'package', 'country.json'))) return join(dir, 'package');
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const found = findPackageDir(join(dir, entry.name));
      if (found) return found;
    }
  }
  return null;
}

function extractInnerSvg(svgText, code) {
  const m = svgText.match(/<svg\b[^>]*>([\s\S]*)<\/svg>\s*$/);
  if (!m) throw new Error(`${code}.svg: could not parse root <svg> element`);
  const rootTag = svgText.slice(0, svgText.indexOf('>') + 1);
  const vb = rootTag.match(/viewBox="([^"]+)"/);
  if (!vb || vb[1] !== VIEWBOX) throw new Error(`${code}.svg: unexpected viewBox ${vb?.[1]}`);
  if (/<svg[\s>]/.test(m[1])) throw new Error(`${code}.svg: nested <svg> found`);
  return m[1].trim();
}

const { buf, version } = await downloadTarball(process.argv[2]);
const workDir = mkdtempSync(join(tmpdir(), 'flag-icons-'));
try {
  const tgz = join(workDir, 'flag-icons.tgz');
  writeFileSync(tgz, buf);
  execFileSync('tar', ['xzf', tgz, '-C', workDir], { stdio: 'pipe' });
  const pkgDir = findPackageDir(workDir);
  if (!pkgDir) throw new Error('flag-icons tarball: package dir (country.json) not found after extraction');

  const countries = JSON.parse(readFileSync(join(pkgDir, 'country.json'), 'utf8'));
  // Only ISO 3166-1 alpha-2 codes: flag-icons also ships non-ISO entries
  // (eu, un, xk, gb-eng, arab, asean, …) which are NOT country codes and
  // are deliberately left out of the sprite.
  const iso = countries.filter((c) => c.iso === true && /^[a-z]{2}$/.test(c.code));
  iso.sort((a, b) => a.code.localeCompare(b.code));

  const symbols = [];
  const names = {};
  for (const { code, name } of iso) {
    const file = join(pkgDir, 'flags', '4x3', `${code}.svg`);
    if (!existsSync(file)) throw new Error(`missing flag file for ISO code ${code}: ${file}`);
    const inner = extractInnerSvg(readFileSync(file, 'utf8'), code);
    symbols.push(`<symbol id="flag-${code}" viewBox="${VIEWBOX}">\n${inner}\n</symbol>`);
    names[code] = name;
  }

  const svg = [
    '<!-- Flags from flag-icons (https://github.com/lipis/flag-icons) — MIT License. -->',
    '<!-- Copyright (c) flag-icons contributors. See https://github.com/lipis/flag-icons/blob/main/LICENSE -->',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">',
    ...symbols,
    GLOBE_SYMBOL,
    '</svg>',
    '',
  ].join('\n');
  writeFileSync(OUT_SVG, svg);

  // countries.js — the app inlines this snippet; keys are the same codes
  // as the sprite symbols, values are the flag-icons English names.
  const js = `// Country names for the flags.svg sprite — generated by tools/build-flags.mjs\n// from flag-icons (https://github.com/lipis/flag-icons, MIT). Do not edit by hand;\n// re-run \`node tools/build-flags.mjs\` to regenerate.\nvar COUNTRY_NAMES = ${JSON.stringify(names, null, 2)};\n`;
  writeFileSync(OUT_DATA, js);

  console.log(`flag-icons ${version}: ${iso.length} ISO country symbols + flag-xx fallback`);
  console.log(`wrote ${OUT_SVG} (${(Buffer.byteLength(svg) / 1024).toFixed(1)} KiB)`);
  console.log(`wrote ${OUT_DATA} (${Object.keys(names).length} names)`);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

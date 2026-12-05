// Technical search checks for the site. Run from anywhere:  node _tools/check.mjs
// Exits 1 if anything fails. Warnings (W) don't fail the run.
//   - every page: one <title>, one description, one <h1>, a canonical that matches its own path,
//     heading levels that don't skip, no duplicate ids
//   - sitemap.xml lists exactly the indexable pages; robots.txt points at it
//   - JSON-LD blocks parse and have the properties Google's docs ask for
//   - internal links, images and #anchors resolve; images have alt, width and height that match the file
//   - nothing loads from another host (the site promises no third-party requests)
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';

process.chdir(new URL('..', import.meta.url).pathname);
const SITE = 'https://chordmentor.nickcoleman.io';
const NOINDEX_PAGES = new Set(['404.html']);

let fails = 0, warns = 0;
const F = (p, m) => { fails++; console.log(`FAIL ${p}: ${m}`); };
const W = (p, m) => { warns++; console.log(`  W  ${p}: ${m}`); };

const pages = [];
(function walk(dir) {
  for (const f of readdirSync(dir)) {
    if (f.startsWith('_') || f.startsWith('.') || f === 'node_modules') continue;
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p);
    else if (f.endsWith('.html')) pages.push(p);
  }
})('.');

const urlPath = rel => '/' + rel.replace(/index\.html$/, '');

// Image size from the file header (PNG and JPEG).
function imageSize(file) {
  const b = readFileSync(file);
  if (b.readUInt32BE(0) === 0x89504e47) return [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return null;
}

const resolve = (from, href) => {
  const u = new URL(href, SITE + urlPath(from));
  return u;
};
const fileFor = path => {
  let p = decodeURIComponent(path).replace(/^\//, '');
  if (p === '' || p.endsWith('/')) p += 'index.html';
  return existsSync(p) ? p : (existsSync(p + '/index.html') ? p + '/index.html' : null);
};

const idsByPage = {};
const indexable = [];
for (const file of pages) {
  const rel = relative('.', file);
  const html = readFileSync(file, 'utf8');
  idsByPage[rel] = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
}

for (const file of pages) {
  const rel = relative('.', file);
  const html = readFileSync(file, 'utf8');
  const path = urlPath(rel);
  const noindex = NOINDEX_PAGES.has(rel);
  if (!noindex) indexable.push(SITE + path);

  const titles = [...html.matchAll(/<title>([^<]*)<\/title>/g)];
  if (titles.length !== 1) F(rel, `${titles.length} <title> tags`);
  else if (titles[0][1].length > 65) W(rel, `title is ${titles[0][1].length} characters (search results may cut it; Google gives no fixed limit)`);
  const descs = [...html.matchAll(/<meta name="description" content="([^"]*)">/g)];
  if (descs.length !== 1) F(rel, `${descs.length} meta descriptions`);
  else if (descs[0][1].length > 160) W(rel, `description is ${descs[0][1].length} characters (search results may cut it; Google gives no fixed limit)`);
  if ((html.match(/<h1[\s>]/g) || []).length !== 1) F(rel, 'needs exactly one <h1>');
  if (!/<html lang="en">/.test(html)) F(rel, 'missing <html lang>');

  const canon = [...html.matchAll(/<link rel="canonical" href="([^"]+)">/g)];
  if (noindex) {
    if (canon.length) F(rel, 'a noindex page should have no canonical');
    if (!/<meta name="robots" content="noindex/.test(html)) F(rel, 'missing noindex');
  } else if (canon.length !== 1 || canon[0][1] !== SITE + path) F(rel, `canonical is ${canon.map(c => c[1])}, expected ${SITE + path}`);

  // Heading order.
  let last = 0;
  for (const m of html.matchAll(/<h([1-6])[\s>]/g)) {
    const n = +m[1];
    if (last && n > last + 1) F(rel, `heading jumps from h${last} to h${n}`);
    last = n;
  }

  // Duplicate ids.
  const seen = new Set();
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) { if (seen.has(m[1])) F(rel, `duplicate id "${m[1]}"`); seen.add(m[1]); }

  // JSON-LD.
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    let j;
    try { j = JSON.parse(m[1]); } catch (e) { F(rel, `JSON-LD doesn't parse: ${e.message}`); continue; }
    const need = { SoftwareApplication: ['name', 'offers'], WebSite: ['name', 'url'], BreadcrumbList: ['itemListElement'] }[j['@type']];
    if (!need) { W(rel, `JSON-LD type ${j['@type']} not checked`); continue; }
    for (const k of need) if (!(k in j)) F(rel, `${j['@type']} JSON-LD missing ${k}`);
    if (j['@type'] === 'BreadcrumbList') {
      if (j.itemListElement.length < 2) F(rel, 'BreadcrumbList needs at least two items');
      j.itemListElement.forEach((it, i) => {
        if (it.position !== i + 1 || !it.name || !it.item) F(rel, `breadcrumb item ${i + 1} is incomplete`);
        else if (it.item.startsWith(SITE) && !fileFor(new URL(it.item).pathname)) F(rel, `breadcrumb URL ${it.item} has no file`);
      });
    }
    if (j['@type'] === 'WebSite' && path !== '/') F(rel, 'WebSite markup belongs on the home page only');
  }

  // Links, scripts, images.
  for (const m of html.matchAll(/<(a|link|script|img|source|video|audio|iframe)\b[^>]*>/g)) {
    const tag = m[0], el = m[1];
    const attr = el === 'a' || el === 'link' ? 'href' : 'src';
    const v = (tag.match(new RegExp(`\\b${attr}="([^"]*)"`)) || [])[1];
    if (v === undefined) continue;
    if (/^(mailto:|tel:|javascript:)/.test(v)) continue;
    const u = resolve(rel, v.replace(/&amp;/g, '&'));
    if (u.origin !== SITE) {
      if (el === 'a' && u.hostname === 'apps.apple.com') continue;
      if (el === 'a') { W(rel, `external link ${u.href}`); continue; }
      if (/rel="(apple-touch-icon|icon|stylesheet|canonical)"/.test(tag) || el !== 'link') F(rel, `loads ${u.href} from another host`);
      continue;
    }
    if (el === 'link' && /rel="canonical"/.test(tag)) continue;
    const target = fileFor(u.pathname);
    if (!target) { F(rel, `${el} ${attr}="${v}" has no file`); continue; }
    if (u.hash && el === 'a') {
      const id = u.hash.slice(1);
      if (!idsByPage[target]?.has(id)) F(rel, `link ${v} points at a missing id`);
    }
    if (el === 'img') {
      const alt = tag.match(/\balt="([^"]*)"/);
      if (!alt) F(rel, `<img ${v}> has no alt attribute`);
      const w = +(tag.match(/\bwidth="(\d+)"/) || [])[1], h = +(tag.match(/\bheight="(\d+)"/) || [])[1];
      if (!w || !h) F(rel, `<img ${v}> has no width and height`);
      else if (!v.endsWith('.svg')) {
        const s = imageSize(target.startsWith('/') ? target : target);
        if (s && Math.abs(w / h - s[0] / s[1]) > 0.01) F(rel, `<img ${v}> is ${w}x${h} in the HTML but the file is ${s[0]}x${s[1]}`);
      }
    }
  }
}

// Sitemap and robots.
const sm = readFileSync('sitemap.xml', 'utf8');
const locs = [...sm.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
for (const u of indexable) if (!locs.includes(u)) F('sitemap.xml', `missing ${u}`);
for (const u of locs) {
  if (!indexable.includes(u)) F('sitemap.xml', `lists ${u}, which isn't an indexable page here`);
  if (new Set(locs).size !== locs.length) F('sitemap.xml', 'duplicate entries');
}
if (/<(priority|changefreq)>/.test(sm)) W('sitemap.xml', 'Google ignores priority and changefreq');
const robots = readFileSync('robots.txt', 'utf8');
if (!robots.includes(`Sitemap: ${SITE}/sitemap.xml`)) F('robots.txt', 'no Sitemap line');
if (/^Disallow:\s*\/\s*$/m.test(robots)) F('robots.txt', 'blocks the whole site');
if (readFileSync('CNAME', 'utf8').trim() !== new URL(SITE).hostname) F('CNAME', "doesn't match the site host");

console.log(`\n${pages.length} pages, ${indexable.length} indexable, ${fails} failures, ${warns} warnings`);
process.exit(fails ? 1 : 0);

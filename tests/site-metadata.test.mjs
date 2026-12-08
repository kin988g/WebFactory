import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { writeSiteMetadata } from '../scripts/site-metadata.mjs';

const hostname = 'www.example.com';
const wrangler = { routes: [{ pattern: hostname, custom_domain: true }] };
const site = { language: 'en', localePrefixes: { en: '/', 'zh-CN': '/zh/' } };
const html = (head = '') => `<!doctype html><html><head>${head}</head><body>Page</body></html>`;

async function writeFiles(dir, files) {
  for (const [name, contents] of Object.entries(files)) {
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  }
}

test('generates a consistent sitemap and reciprocal language links with Cloudflare URLs', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'webfactory-metadata-'));
  const dir = temp.path;
  await writeFiles(dir, {
    'index.html': html(),
    'guide/index.html': html('<script>const example = "</head>";</script>'),
    'zh/guide/index.html': html(),
    'tip.html': html(),
    'hidden.html': html('<META content="follow, noindex" name="robots">'),
    'alternate.html': html('<link rel="canonical" href="/guide/">'),
    '404.html': html(),
    'version.json': '{"commit":"local"}',
    'robots.txt': 'User-agent: *\nDisallow: /hidden',
  });
  await writeSiteMetadata(dir, site, wrangler);

  const guidePath = join(dir, 'guide/index.html');
  const guide = await readFile(guidePath, 'utf8');
  assert.match(guide, /<script>const example = "<\/head>";<\/script>/);
  assert.match(guide, /rel="canonical" href="https:\/\/www\.example\.com\/guide\/"/);
  const translated = await readFile(join(dir, 'zh/guide/index.html'), 'utf8');
  for (const page of [guide, translated]) {
    assert.match(page, /hreflang="en" href="https:\/\/www\.example\.com\/guide\/"/);
    assert.match(page, /hreflang="zh-CN" href="https:\/\/www\.example\.com\/zh\/guide\/"/);
    assert.match(page, /hreflang="x-default" href="https:\/\/www\.example\.com\/guide\/"/);
  }
  assert.doesNotMatch(await readFile(join(dir, 'tip.html'), 'utf8'), /hreflang|googletagmanager/);
  const sitemap = await readFile(join(dir, 'sitemap.xml'), 'utf8');
  assert.deepEqual([...sitemap.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]), [
    'https://www.example.com/',
    'https://www.example.com/guide/',
    'https://www.example.com/tip',
    'https://www.example.com/zh/guide/',
  ]);
  await writeSiteMetadata(dir, site, wrangler);
  assert.equal(await readFile(guidePath, 'utf8'), guide);
  assert.equal(await readFile(join(dir, 'robots.txt'), 'utf8'),
    'User-agent: *\nDisallow: /hidden\nSitemap: https://www.example.com/sitemap.xml\n');
});

test('writes default robots rules and a sitemap link once for a custom domain', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'webfactory-metadata-'));
  const dir = temp.path;
  await writeFiles(dir, { 'index.html': html() });
  await writeSiteMetadata(dir, site, wrangler);
  const path = join(dir, 'robots.txt');
  const defaults = 'User-agent: *\nAllow: /\n\nSitemap: https://www.example.com/sitemap.xml\n';
  assert.equal(await readFile(path, 'utf8'), defaults);
  await writeSiteMetadata(dir, site, wrangler);
  assert.equal(await readFile(path, 'utf8'), defaults);
});

test('keeps preview builds independent of a domain and supports optional Tag Manager', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'webfactory-metadata-'));
  const dir = temp.path;
  const indexPath = join(dir, 'index.html');
  const existing = html('<script src="https://www.googletagmanager.com/gtm.js?id=GTM-EXISTING"></script>');
  await writeFiles(dir, { 'index.html': html(), 'existing.html': existing });
  await writeSiteMetadata(dir, site, {});
  assert.equal(await readFile(indexPath, 'utf8'), html());
  assert.equal(existsSync(join(dir, 'sitemap.xml')), false);
  assert.equal(existsSync(join(dir, 'robots.txt')), false);

  const tracked = { ...site, googleTagId: 'GTM-TEST' };
  await writeSiteMetadata(dir, tracked, {});
  const result = await readFile(indexPath, 'utf8');
  assert.match(result, /<head>\s*<script>[\s\S]*googletagmanager\.com\/gtm\.js\?id=GTM-TEST[\s\S]*<\/head>/);
  assert.match(result, /<body><noscript><iframe[^>]+ns\.html\?id=GTM-TEST/);
  assert.doesNotMatch(result, /rel="canonical"/);
  assert.equal(await readFile(join(dir, 'existing.html'), 'utf8'), existing);
  await writeSiteMetadata(dir, tracked, {});
  assert.equal(await readFile(indexPath, 'utf8'), result);
  await assert.rejects(writeSiteMetadata(dir, { ...site, googleTagId: '<script>' }, {}), /GTM container ID/);
});

import { appendFile, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { parse } from 'parse5';
import { domainPattern } from './domain-inventory.mjs';
import { releaseHostname } from './release-hostname.mjs';

const attribute = (element, name) => element.attrs?.find((attr) => attr.name === name)?.value;
const escapeMarkup = (value) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
  .replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll("'", '&apos;');

function pagePath(filename, htmlHandling) {
  const path = '/' + filename.split('/').map(encodeURIComponent).join('/');
  if (htmlHandling === 'none') return path;
  if (path === '/index.html') return '/';
  const directoryIndex = path.endsWith('/index.html');
  const stem = directoryIndex ? path.slice(0, -11) : path.slice(0, -5);
  return htmlHandling === 'force-trailing-slash' || (htmlHandling === 'auto-trailing-slash' && directoryIndex)
    ? stem + '/' : stem;
}

function languageCode(value) {
  if (typeof value !== 'string') throw new Error('Supply a language code in site.config.json.');
  return Intl.getCanonicalLocales(value)[0];
}

function readLocalePrefixes(locales) {
  const prefixes = new Set();
  const languages = new Set();
  return Object.entries(locales).map(([code, prefix]) => {
    const language = languageCode(code);
    if (!/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(prefix) || prefixes.has(prefix) || languages.has(language)) {
      throw new Error('Use a distinct path prefix ending in / for each language in localePrefixes.');
    }
    prefixes.add(prefix);
    languages.add(language);
    return { language, prefix };
  }).sort((left, right) => right.prefix.length - left.prefix.length);
}

function sameCanonical(href, url) {
  if (!href) return false;
  try {
    return new URL(href, url).href === url;
  } catch {
    return false;
  }
}

function googleTag(id) {
  return `<script>
{
  window.dataLayer = window.dataLayer || [];
  window.dataLayer.push({'gtm.start': Date.now(), event: 'gtm.js'});
  const script = document.createElement('script');
  script.async = true;
  script.src = 'https://www.googletagmanager.com/gtm.js?id=${id}';
  document.head.appendChild(script);
}
</script>`;
}

async function readPage(path, filename, origin, htmlHandling) {
  const content = await readFile(path, 'utf8');
  const html = parse(content, { sourceCodeLocationInfo: true }).childNodes
    .find((node) => node.tagName === 'html');
  const head = html.childNodes.find((node) => node.tagName === 'head');
  if (!head.sourceCodeLocation?.startTag) return null;

  const urlPath = pagePath(filename, htmlHandling);
  const url = origin + urlPath;
  const links = head.childNodes.filter((node) => node.tagName === 'link');
  const canonical = links.find((node) => attribute(node, 'rel')?.toLowerCase() === 'canonical');
  const noindex = head.childNodes.some((node) => node.tagName === 'meta'
    && ['robots', 'googlebot'].includes(attribute(node, 'name')?.toLowerCase())
    && /(?:^|[\s,])(?:noindex|none)(?:$|[\s,])/i.test(attribute(node, 'content') ?? ''));
  const errorPage = /^(404|500)(?:\/index)?\.html$/.test(filename);
  const indexable = Boolean(origin) && !noindex && !errorPage;
  const hasManualAlternates = links.some((node) => attribute(node, 'hreflang') !== undefined);
  const hasTag = head.childNodes.some((node) => node.tagName === 'script'
    && [attribute(node, 'src'), ...(node.childNodes ?? []).map((child) => child.value)]
      .some((value) => value?.includes('googletagmanager.com/gtm.js')));
  const body = html.childNodes.find((node) => node.tagName === 'body');
  return {
    path, urlPath, url, content, hasManualAlternates, hasTag,
    canonical: indexable && !canonical ? url : null,
    sitemap: indexable && (!canonical || sameCanonical(attribute(canonical, 'href'), url)),
    headStart: head.sourceCodeLocation.startTag.endOffset,
    headEnd: head.sourceCodeLocation.endTag?.startOffset ?? head.sourceCodeLocation.startTag.endOffset,
    bodyStart: body.sourceCodeLocation?.startTag?.endOffset,
    alternates: '',
  };
}

function addAlternates(pages, locales, language) {
  const groups = new Map();
  for (const page of pages.filter(({ sitemap }) => sitemap)) {
    const locale = locales.find(({ prefix }) => page.urlPath.startsWith(prefix)
      || page.urlPath + '/' === prefix);
    if (!locale) continue;
    const key = page.urlPath.slice(locale.prefix.length).replace(/\/$/, '');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ page, language: locale.language });
  }
  for (const group of groups.values()) {
    if (group.length < 2 || group.some(({ page }) => page.hasManualAlternates)
      || new Set(group.map((entry) => entry.language)).size !== group.length) continue;
    const alternate = (code, url) => `<link rel="alternate" hreflang="${code}" href="${escapeMarkup(url)}">`;
    const links = group.map(({ page, language: code }) => alternate(code, page.url));
    const fallback = group.find((entry) => entry.language === language);
    if (fallback) links.push(alternate('x-default', fallback.page.url));
    group.forEach(({ page }) => { page.alternates = links.join('\n'); });
  }
}

async function updatePage(page, tagId) {
  let { content } = page;
  if (tagId && !page.hasTag && page.bodyStart !== undefined) {
    const iframe = `<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=${tagId}" title="Google Tag Manager" hidden></iframe></noscript>`;
    content = content.slice(0, page.bodyStart) + iframe + content.slice(page.bodyStart);
  }
  const metadata = [page.canonical && `<link rel="canonical" href="${escapeMarkup(page.canonical)}">`, page.alternates]
    .filter(Boolean).join('\n');
  if (metadata) content = content.slice(0, page.headEnd) + '\n' + metadata + '\n' + content.slice(page.headEnd);
  if (tagId && !page.hasTag) {
    content = content.slice(0, page.headStart) + '\n' + googleTag(tagId) + '\n' + content.slice(page.headStart);
  }
  if (content !== page.content) await writeFile(page.path, content);
}

export async function writeSiteMetadata(directory, site, wrangler, override) {
  const { language, localePrefixes = {}, googleTagId } = site;
  const locales = readLocalePrefixes(localePrefixes);
  const defaultLanguage = languageCode(language);
  if (googleTagId != null && (typeof googleTagId !== 'string' || !/^GTM-[A-Z0-9]+$/.test(googleTagId))) {
    throw new Error('Set googleTagId to a GTM container ID or null in site.config.json.');
  }
  const hostname = releaseHostname(wrangler, override);
  if (hostname && (hostname.length > 253 || !domainPattern.test(hostname))) {
    throw new Error('Set a lowercase public hostname in wrangler.json or WEBFACTORY_CUSTOM_DOMAIN.');
  }
  if (!hostname && !googleTagId) return;

  const origin = hostname ? `https://${hostname}` : '';
  const htmlHandling = wrangler.assets?.html_handling ?? 'auto-trailing-slash';
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const pages = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.html')) continue;
    const path = join(entry.parentPath, entry.name);
    const page = await readPage(path, relative(directory, path).split(sep).join('/'), origin, htmlHandling);
    if (page) pages.push(page);
  }
  addAlternates(pages, locales, defaultLanguage);
  for (const page of pages) await updatePage(page, googleTagId);

  if (!hostname) return;
  const urls = [...new Set(pages.filter(({ sitemap }) => sitemap).map(({ url }) => url))].sort();
  if (!urls.length) return;
  const sitemap = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((url) => `  <url><loc>${escapeMarkup(url)}</loc></url>`),
    '</urlset>\n',
  ].join('\n');
  await writeFile(join(directory, 'sitemap.xml'), sitemap, { flag: 'wx' }).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const robotsPath = join(directory, 'robots.txt');
  const robots = await readFile(robotsPath, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const sitemapLine = `Sitemap: ${origin}/sitemap.xml`;
  if (robots === null) {
    await writeFile(robotsPath, `User-agent: *\nAllow: /\n\n${sitemapLine}\n`);
  } else if (!robots.split(/\r?\n/).some((line) => line.trim() === sitemapLine)) {
    await appendFile(robotsPath, `${robots && !robots.endsWith('\n') ? '\n' : ''}${sitemapLine}\n`);
  }
}

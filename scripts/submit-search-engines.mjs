import { setTimeout as delay } from 'node:timers/promises';

const secretNames = [
  'GOOGLE_OAUTH_CLIENT_ID',
  'GOOGLE_OAUTH_CLIENT_SECRET',
  'GOOGLE_OAUTH_REFRESH_TOKEN',
  'BING_WEBMASTER_API_KEY',
  'CLOUDFLARE_DNS_API_TOKEN',
];

export function normalizeSite(address) {
  const site = new URL(address);
  if (site.protocol !== 'https:' || site.username || site.password ||
      site.pathname !== '/' || site.search || site.hash) {
    throw new Error('Pass the verified HTTPS origin, for example https://example.com.');
  }

  return {
    origin: site.origin,
    hostname: site.hostname.toLowerCase(),
    sitemap: `${site.origin}/sitemap.xml`,
    bingSiteUrl: `${site.origin}/`,
  };
}

export async function submitSearchEngines(siteUrl, options = {}) {
  const site = normalizeSite(siteUrl);
  const fetchImpl = options.fetch ?? fetch;
  const sleep = options.sleep ?? delay;
  const attempts = options.attempts ?? 8;
  const secrets = readSecrets(options.env ?? process.env);
  await assertSitemap(fetchImpl, site.sitemap);

  const accessToken = await googleAccessToken(fetchImpl, secrets);
  const zone = await cloudflareZone(fetchImpl, secrets.CLOUDFLARE_DNS_API_TOKEN, site.hostname);
  const txt = await googleVerificationToken(fetchImpl, accessToken, zone.name);
  await ensureDnsRecord(fetchImpl, secrets.CLOUDFLARE_DNS_API_TOKEN, zone, {
    type: 'TXT',
    name: zone.name,
    content: txt,
  });
  await waitForDns(options.lookupTxt ?? ((name) => lookupTxt(name, fetchImpl)), zone.name, txt, {
    sleep,
    attempts,
    label: `Google verification TXT for ${zone.name}`,
  });
  await verifyGoogleDomain(fetchImpl, accessToken, zone.name);
  await addGoogleProperty(fetchImpl, accessToken, zone.name);
  await submitGoogleSitemap(fetchImpl, accessToken, zone.name, site.sitemap);

  await bingRequest(fetchImpl, secrets.BING_WEBMASTER_API_KEY, 'AddSite', {
    method: 'POST',
    body: { siteUrl: site.bingSiteUrl },
  });
  const bingSite = await bingSiteRecord(fetchImpl, secrets.BING_WEBMASTER_API_KEY, site.hostname);
  const cname = bingCnameName(bingSite.DnsVerificationCode, site.hostname);
  await ensureDnsRecord(fetchImpl, secrets.CLOUDFLARE_DNS_API_TOKEN, zone, {
    type: 'CNAME',
    name: cname,
    content: 'verify.bing.com',
    proxied: false,
  });
  await waitForDns(options.lookupCname ?? ((name) => lookupCname(name, fetchImpl)), cname, 'verify.bing.com', {
    sleep,
    attempts,
    label: `Bing verification CNAME for ${site.hostname}`,
  });
  await verifyBing(fetchImpl, secrets.BING_WEBMASTER_API_KEY, bingSite.Url ?? site.bingSiteUrl, sleep, attempts);
  await bingRequest(fetchImpl, secrets.BING_WEBMASTER_API_KEY, 'SubmitFeed', {
    method: 'POST',
    body: { siteUrl: bingSite.Url ?? site.bingSiteUrl, feedUrl: site.sitemap },
  });

  return {
    domain: zone.name,
    sitemap: site.sitemap,
    googleProperty: `sc-domain:${zone.name}`,
    bingSite: bingSite.Url ?? site.bingSiteUrl,
  };
}

function readSecrets(env) {
  const missing = secretNames.filter((name) => !env[name]);
  if (missing.length > 0) {
    throw new Error(`Missing local credentials: ${missing.join(', ')}.`);
  }

  return Object.fromEntries(secretNames.map((name) => [name, env[name]]));
}

async function assertSitemap(fetchImpl, sitemap) {
  const response = await fetchImpl(sitemap, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  const type = response.headers.get('content-type') ?? '';
  const body = await response.text();
  if (response.status !== 200 || !body.includes('<urlset')) {
    throw new Error(`Expected a sitemap at ${sitemap}. Received HTTP ${response.status} (${type}).`);
  }
}

async function googleAccessToken(fetchImpl, secrets) {
  const body = new URLSearchParams({
    client_id: secrets.GOOGLE_OAUTH_CLIENT_ID,
    client_secret: secrets.GOOGLE_OAUTH_CLIENT_SECRET,
    refresh_token: secrets.GOOGLE_OAUTH_REFRESH_TOKEN,
    grant_type: 'refresh_token',
  });
  const response = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  const payload = await readJson(response);
  if (!payload.access_token) throw new Error('Google did not return an access token.');
  return payload.access_token;
}

async function googleVerificationToken(fetchImpl, accessToken, domain) {
  const response = await fetchImpl('https://www.googleapis.com/siteVerification/v1/token', {
    method: 'POST',
    headers: googleHeaders(accessToken),
    body: JSON.stringify({
      site: { type: 'INET_DOMAIN', identifier: domain },
      verificationMethod: 'DNS_TXT',
    }),
  });
  const payload = await readJson(response);
  if (!payload.token?.startsWith('google-site-verification=')) {
    throw new Error('Google did not return a DNS verification token.');
  }
  return payload.token;
}

async function verifyGoogleDomain(fetchImpl, accessToken, domain) {
  const response = await fetchImpl(
    'https://www.googleapis.com/siteVerification/v1/webResource?verificationMethod=DNS_TXT',
    {
      method: 'POST',
      headers: googleHeaders(accessToken),
      body: JSON.stringify({ site: { type: 'INET_DOMAIN', identifier: domain } }),
    },
  );
  await readJson(response);
}

async function addGoogleProperty(fetchImpl, accessToken, domain) {
  const response = await fetchImpl(
    `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(`sc-domain:${domain}`)}`,
    { method: 'PUT', headers: { authorization: `Bearer ${accessToken}` } },
  );
  await readJson(response);
}

async function submitGoogleSitemap(fetchImpl, accessToken, domain, sitemap) {
  const property = encodeURIComponent(`sc-domain:${domain}`);
  const response = await fetchImpl(
    `https://www.googleapis.com/webmasters/v3/sites/${property}/sitemaps/${encodeURIComponent(sitemap)}`,
    { method: 'PUT', headers: { authorization: `Bearer ${accessToken}` } },
  );
  await readJson(response);
}

function googleHeaders(accessToken) {
  return {
    authorization: `Bearer ${accessToken}`,
    'content-type': 'application/json',
  };
}

async function cloudflareZone(fetchImpl, token, hostname) {
  const labels = hostname.split('.');
  for (let start = 0; start <= labels.length - 2; start++) {
    const name = labels.slice(start).join('.');
    const url = new URL('https://api.cloudflare.com/client/v4/zones');
    url.searchParams.set('name', name);
    url.searchParams.set('status', 'active');
    const payload = await cloudflare(fetchImpl, token, url);
    const zone = payload.result?.find((item) => item.name === name && item.id);
    if (zone) return { id: zone.id, name: zone.name };
  }

  throw new Error(`Cloudflare has no active zone for ${hostname}.`);
}

async function ensureDnsRecord(fetchImpl, token, zone, record) {
  const listed = new URL(`https://api.cloudflare.com/client/v4/zones/${zone.id}/dns_records`);
  listed.searchParams.set('type', record.type);
  listed.searchParams.set('name', record.name);
  const existing = await cloudflare(fetchImpl, token, listed);
  const current = existing.result?.find((item) => item.content === record.content);
  if (current) {
    if (record.proxied === false && current.proxied) {
      await cloudflare(
        fetchImpl,
        token,
        `https://api.cloudflare.com/client/v4/zones/${zone.id}/dns_records/${current.id}`,
        { method: 'PATCH', body: { proxied: false } },
      );
    }
    return;
  }

  if (record.type === 'CNAME' && existing.result?.length) {
    throw new Error(`A CNAME already exists at ${record.name} and points elsewhere. Leave it unchanged.`);
  }

  await cloudflare(fetchImpl, token, `https://api.cloudflare.com/client/v4/zones/${zone.id}/dns_records`, {
    method: 'POST',
    body: { ...record, ttl: 300 },
  });
}

async function cloudflare(fetchImpl, token, url, { method = 'GET', body } = {}) {
  const response = await fetchImpl(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await readJson(response);
  if (payload.success === false) {
    throw new Error(`Cloudflare DNS request failed with HTTP ${response.status}.`);
  }
  return payload;
}

async function bingSiteRecord(fetchImpl, apiKey, hostname) {
  const payload = await bingRequest(fetchImpl, apiKey, 'GetUserSites');
  const sites = Array.isArray(payload.d) ? payload.d : [];
  const site = sites.find((item) => {
    try {
      return new URL(item.Url).hostname.toLowerCase() === hostname;
    } catch {
      return false;
    }
  });
  if (!site?.DnsVerificationCode) {
    throw new Error(`Bing did not return a DNS verification code for ${hostname}.`);
  }
  return site;
}

export function bingCnameName(dnsVerificationCode, hostname) {
  const code = String(dnsVerificationCode).replace(/\.$/, '').toLowerCase();
  if (code.endsWith(`.${hostname}`)) return code;
  if (!code.includes('.')) return `${code}.${hostname}`;
  throw new Error(`Bing returned a DNS verification name outside ${hostname}.`);
}

async function verifyBing(fetchImpl, apiKey, siteUrl, sleep, attempts) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const payload = await bingRequest(fetchImpl, apiKey, 'VerifySite', {
      method: 'POST',
      body: { siteUrl },
    });
    if (payload.d === true) return;
    if (attempt === attempts) throw new Error(`Bing has not verified ${siteUrl}.`);
    await sleep(5_000);
  }
}

async function bingRequest(fetchImpl, apiKey, methodName, { method = 'GET', body } = {}) {
  const url = new URL(`https://ssl.bing.com/webmaster/api.svc/json/${methodName}`);
  url.searchParams.set('apikey', apiKey);
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error(`Bing ${methodName} request failed.`);
  }
  return readJson(response);
}

async function waitForDns(lookup, name, expected, { sleep, attempts, label }) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const values = await lookup(name);
    if (values.includes(expected)) return;
    if (attempt === attempts) throw new Error(`${label} is not visible in public DNS yet.`);
    await sleep(5_000);
  }
}

async function lookupTxt(name, fetchImpl) {
  const answers = await dnsAnswers(fetchImpl, name, 'TXT');
  return answers.map((value) => value.replace(/^"|"$/g, ''));
}

async function lookupCname(name, fetchImpl) {
  const answers = await dnsAnswers(fetchImpl, name, 'CNAME');
  return answers.map((value) => value.replace(/\.$/, '').toLowerCase());
}

async function dnsAnswers(fetchImpl, name, type) {
  const url = new URL('https://cloudflare-dns.com/dns-query');
  url.searchParams.set('name', name);
  url.searchParams.set('type', type);
  const response = await fetchImpl(url, { headers: { accept: 'application/dns-json' } });
  const payload = await readJson(response);
  return (payload.Answer ?? []).map((answer) => String(answer.data));
}

async function readJson(response) {
  const text = await response.text();
  if (!response.ok) {
    let host = 'the search service';
    try {
      host = new URL(response.url).host || host;
    } catch {
      host = 'the search service';
    }
    throw new Error(`HTTP ${response.status} from ${host}: ${sanitize(text).slice(0, 300)}`);
  }
  if (!text) return {};
  return JSON.parse(text);
}

function sanitize(value) {
  return String(value)
    .replace(/apikey=[^&\s]+/gi, 'apikey=redacted')
    .replace(/Bearer\s+\S+/gi, 'Bearer redacted')
    .replace(/ya29\.[0-9A-Za-z\-_]+/g, 'redacted');
}

async function main() {
  const address = process.argv[2] ?? process.env.SITE_URL;
  if (!address) throw new Error('Usage: npm run search:submit -- https://example.com');
  const result = await submitSearchEngines(address);
  console.log(`Submitted ${result.sitemap} to ${result.googleProperty} and Bing ${result.bingSite}`);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(sanitize(error.message));
    process.exitCode = 1;
  });
}

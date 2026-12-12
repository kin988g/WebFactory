import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bingCnameName, submitSearchEngines } from '../scripts/submit-search-engines.mjs';

const secrets = {
  GOOGLE_OAUTH_CLIENT_ID: 'google-client',
  GOOGLE_OAUTH_CLIENT_SECRET: 'google-secret',
  GOOGLE_OAUTH_REFRESH_TOKEN: 'google-refresh',
  BING_WEBMASTER_API_KEY: 'bing-secret-key',
  CLOUDFLARE_DNS_API_TOKEN: 'cloudflare-dns-token',
};

const txt = 'google-site-verification=abc123';
const cname = '258cad36b9eee22f1cfdeb4c239d26bb.example.com';

test('verifies the domain and submits the live sitemap once', async () => {
  const dns = { txt: [], cname: [] };
  const { fetch, calls } = fakeFetch(dns);
  const result = await submitSearchEngines('https://example.com', {
    env: secrets,
    fetch,
    sleep: async () => {},
  });

  assert.deepEqual(result, {
    domain: 'example.com',
    sitemap: 'https://example.com/sitemap.xml',
    googleProperty: 'sc-domain:example.com',
    bingSite: 'https://example.com/',
  });
  assert.deepEqual(dns.txt, [{ type: 'TXT', name: 'example.com', content: txt, ttl: 300 }]);
  assert.deepEqual(dns.cname, [{
    type: 'CNAME',
    name: cname,
    content: 'verify.bing.com',
    proxied: false,
    ttl: 300,
  }]);
  assert.equal(calls.filter((call) => call.method === 'DELETE').length, 0);
  const googleSitemap = calls.find((call) => call.href.includes('/webmasters/v3/sites/') && call.href.includes('/sitemaps/'));
  assert.equal(googleSitemap.method, 'PUT');
  assert.equal(decodeURIComponent(googleSitemap.href.split('/sitemaps/')[1]), 'https://example.com/sitemap.xml');
  assert.equal(calls.some((call) => JSON.stringify(call).includes('bing-secret-key')), false);
});

test('leaves an existing verification record in place', async () => {
  const dns = {
    txt: [{ id: 'txt1', name: 'example.com', content: txt }],
    cname: [{ id: 'cname1', name: cname, content: 'verify.bing.com', proxied: true }],
  };
  const { fetch, calls } = fakeFetch(dns);

  await submitSearchEngines('https://example.com', {
    env: secrets,
    fetch,
    lookupTxt: async () => [txt],
    lookupCname: async () => ['verify.bing.com'],
    sleep: async () => {},
  });

  assert.equal(calls.filter((call) => call.method === 'POST' && call.href.includes('/dns_records')).length, 0);
  assert.equal(dns.cname[0].proxied, false);
});

test('stops when the Bing CNAME belongs to another target', async () => {
  const dns = {
    txt: [{ id: 'txt1', name: 'example.com', content: txt }],
    cname: [{ id: 'cname1', name: cname, content: 'elsewhere.example', proxied: false }],
  };
  const { fetch } = fakeFetch(dns);

  await assert.rejects(
    submitSearchEngines('https://example.com', {
      env: secrets,
      fetch,
      lookupTxt: async () => [txt],
      sleep: async () => {},
      attempts: 1,
    }),
    /points elsewhere/,
  );
  assert.equal(dns.cname[0].content, 'elsewhere.example');
});

test('names missing local credentials and redacts Bing failures', async () => {
  await assert.rejects(submitSearchEngines('https://example.com', { env: {} }), /GOOGLE_OAUTH_CLIENT_ID/);

  const dns = { txt: [], cname: [] };
  const { fetch } = fakeFetch(dns, { bingStatus: 403, bingBody: 'apikey=bing-secret-key rejected' });
  await assert.rejects(
    submitSearchEngines('https://example.com', {
      env: secrets,
      fetch,
      lookupTxt: async () => [txt],
      lookupCname: async () => ['verify.bing.com'],
      sleep: async () => {},
      attempts: 1,
    }),
    (error) => {
      assert.match(error.message, /apikey=redacted/);
      assert.equal(error.message.includes('bing-secret-key'), false);
      return true;
    },
  );
});

test('rejects a verification name for a different hostname', () => {
  assert.equal(bingCnameName('ABC.example.com', 'example.com'), 'abc.example.com');
  assert.throws(() => bingCnameName('abc.other.example', 'example.com'), /outside example.com/);
});

function fakeFetch(dns, { bingStatus = 200, bingBody = '' } = {}) {
  const calls = [];
  let bingVerified = false;

  return {
    calls,
    fetch: async (input, options = {}) => {
      const href = String(input);
      const method = options.method ?? 'GET';
      const body = typeof options.body === 'string' ? options.body : options.body?.toString();
      calls.push({ method, href: href.split('?')[0], body });
      const url = new URL(href);

      if (url.hostname === 'cloudflare-dns.com' && url.pathname === '/dns-query') {
        const isTxt = url.searchParams.get('type') === 'TXT';
        assert.equal(url.searchParams.get('type'), isTxt ? 'TXT' : 'CNAME');
        assert.equal(url.searchParams.get('name'), isTxt ? 'example.com' : cname);
        return json({ Answer: [{ data: isTxt ? `"${dns.txt[0].content}"` : 'Verify.Bing.com.' }] });
      }
      if (url.pathname === '/sitemap.xml') {
        return xml('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/</loc></url></urlset>');
      }
      if (url.hostname === 'oauth2.googleapis.com') {
        assert.equal(body.includes('google-refresh'), true);
        return json({ access_token: 'ya29.access' });
      }
      if (url.pathname === '/siteVerification/v1/token') {
        return json({ token: txt });
      }
      if (url.pathname === '/siteVerification/v1/webResource') {
        return json({ id: 'example.com', owners: ['owner@example.com'] });
      }
      if (url.pathname.startsWith('/webmasters/v3/sites/')) return empty();
      if (url.pathname === '/client/v4/zones') {
        return json({ success: true, result: [{ id: 'zone1', name: 'example.com' }] });
      }
      if (url.pathname === '/client/v4/zones/zone1/dns_records' && method === 'GET') {
        const type = url.searchParams.get('type');
        return json({ success: true, result: type === 'TXT' ? dns.txt : dns.cname });
      }
      if (url.pathname === '/client/v4/zones/zone1/dns_records' && method === 'POST') {
        const record = JSON.parse(body);
        dns[record.type === 'TXT' ? 'txt' : 'cname'].push(record);
        return json({ success: true, result: record });
      }
      if (url.pathname.startsWith('/client/v4/zones/zone1/dns_records/') && method === 'PATCH') {
        dns.cname[0].proxied = JSON.parse(body).proxied;
        return json({ success: true, result: dns.cname[0] });
      }
      if (url.pathname.endsWith('/AddSite')) return json({ d: null });
      if (url.pathname.endsWith('/GetUserSites')) {
        return json({
          d: [{
            Url: 'https://example.com/',
            DnsVerificationCode: cname,
            AuthenticationCode: 'DO-NOT-USE-FOR-DNS',
            IsVerified: bingVerified,
          }],
        });
      }
      if (url.pathname.endsWith('/VerifySite')) {
        bingVerified = true;
        return json({ d: true });
      }
      if (url.pathname.endsWith('/SubmitFeed')) {
        if (bingStatus !== 200) return text(bingBody, bingStatus);
        assert.equal(JSON.parse(body).feedUrl, 'https://example.com/sitemap.xml');
        return json({ d: null });
      }

      throw new Error(`Unexpected ${method} ${url.pathname}`);
    },
  };
}

function json(payload, status = 200) {
  return text(JSON.stringify(payload), status, 'application/json');
}

function xml(payload) {
  return text(payload, 200, 'application/xml');
}

function empty() {
  return new Response(null, { status: 204 });
}

function text(payload, status, type = 'text/plain') {
  return new Response(payload, { status, headers: { 'content-type': type } });
}

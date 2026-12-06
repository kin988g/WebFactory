import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDnsPlan, buildDnsPlan, verifyPublicDns } from '../scripts/domain-dns.mjs';
import { createDnsRecords, readDnsState } from '../scripts/dns-providers.mjs';
import { parseDnsConfig } from '../scripts/dns-records.mjs';

const domain = 'example.com';
const mx = { name: '@', type: 'MX', content: 'MX1.MAIL.EXAMPLE.NET.', priority: 10 };
const spf = { name: '@', type: 'TXT', content: 'v=spf1 include:mail.example.net -all' };
const dkim = { name: 'mail._domainkey.example.com', type: 'TXT', content: 'v=DKIM1; p=example' };
const config = parseDnsConfig({ domain, provider: 'godaddy', records: [mx, spf, dkim] });
const state = { target: { provider: 'godaddy', status: 'active' }, records: [] };

test('rejects out-of-zone names and conflicting desired records', () => {
  assert.throws(() => parseDnsConfig({ domain, provider: 'godaddy', records: [{ ...mx, name: 'other.net' }] }), /within example.com/);
  assert.throws(() => parseDnsConfig({ domain, provider: 'godaddy', records: [spf, { ...spf, content: 'v=spf1 -all' }] }), /incompatible/);
});

test('preserves the underscore in a Domain Connect CNAME target', () => {
  const content = '_domainconnect.gd.domaincontrol.com';
  const parsed = parseDnsConfig({
    domain, provider: 'cloudflare', records: [{ name: '_domainconnect.example.com', type: 'CNAME', content }],
  });
  assert.equal(parsed.records[0].content, content);
});

test('preserves unrelated TXT records and reports existing mail conflicts', () => {
  const unrelatedTxt = { name: domain, type: 'TXT', content: 'other-service=verified' };
  const oldMx = { name: domain, type: 'MX', content: 'old.mail.example.net', priority: 10 };
  const oldSpf = { name: domain, type: 'TXT', content: 'v=spf1 -all' };
  const plan = buildDnsPlan(config, { ...state, records: [unrelatedTxt, oldMx, oldSpf] });
  assert.deepEqual(plan.conflicts, [oldMx, oldSpf]);
});

test('checks delegation and CNAME conflicts before adding records', () => {
  const alias = { name: dkim.name, type: 'CNAME', content: 'other.example.net' };
  const delegation = { name: '_domainkey.example.com', type: 'NS', content: 'ns.example.net' };
  const plan = buildDnsPlan(config, { ...state, records: [alias, delegation] });
  assert.deepEqual(new Set(plan.conflicts), new Set([alias, delegation]));
});

test('rejects a stale approval before invoking a provider write', async () => {
  const plan = buildDnsPlan(config, state);
  const read = async () => ({ ...state, records: [{ ...config.records[0] }] });
  await assert.rejects(applyDnsPlan(config, plan.planId, {
    read,
    create: () => assert.fail('A stale approval must not create records.'),
  }), /approved plan no longer matches/);
});

test('applies only missing records and a fresh plan becomes a no-op', async () => {
  const records = [config.records[0]];
  const read = async () => ({ ...state, records });
  const create = async (requestedDomain, target, add) => {
    assert.equal(requestedDomain, domain);
    assert.equal(target.provider, 'godaddy');
    assert.deepEqual(add, config.records.slice(1));
    records.push(...add);
  };
  const plan = buildDnsPlan(config, await read());
  const applied = await applyDnsPlan(config, plan.planId, { read, create });
  assert.deepEqual(applied.add, []);
  await applyDnsPlan(config, applied.planId, { read, create: () => assert.fail('Nothing needs to be added.') });
});

test('verifies split DKIM TXT answers and the complete MX set', async () => {
  const resolver = {
    resolveNs: async () => ['ns2.example.net', 'NS1.EXAMPLE.NET.'],
    resolve: async (name, type) => {
      if (type === 'CNAME') throw Object.assign(new Error('No CNAME'), { code: 'ENODATA' });
      if (type === 'MX') return [{ exchange: mx.content, priority: 10 }, { exchange: 'old.example.net', priority: 20 }];
      return name === dkim.name ? [['v=DKIM1; ', 'p=example']] : [[spf.content], ['another=record']];
    },
  };
  const report = await verifyPublicDns(config, resolver);
  assert.deepEqual(report.nameservers, ['ns1.example.net', 'ns2.example.net']);
  assert.deepEqual(report.missing, []);
  assert.equal(report.conflicts[0].content, 'old.example.net');
});

test('fails the delegation check when records still resolve from the old provider', async () => {
  const cutover = parseDnsConfig({
    domain, provider: 'cloudflare', nameservers: ['ns2.example.net', 'ns1.example.net'], records: [spf],
  });
  const report = await verifyPublicDns(cutover, {
    resolveNs: async () => ['ns1.domaincontrol.com', 'ns2.domaincontrol.com'],
    resolve: async (_name, type) => type === 'TXT' ? [[spf.content]] : [],
  });
  assert.deepEqual(report.missing, []);
  assert.equal(report.delegationMatches, false);
});

test('reads every GoDaddy page and sends relative names on create', async (t) => {
  const previous = process.env.GODADDY_PAT;
  process.env.GODADDY_PAT = 'test-value';
  t.after(() => {
    if (previous === undefined) delete process.env.GODADDY_PAT;
    else process.env.GODADDY_PAT = previous;
  });
  const servers = ['ns1.domaincontrol.com', 'ns2.domaincontrol.com'];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, ...options });
    if (url.pathname.includes('/domain-names/')) {
      return Response.json({ domain, status: 'ACTIVE', nameServers: servers });
    }
    if (options.method === 'POST') return Response.json({ recordId: 'created' }, { status: 201 });
    const name = url.searchParams.get('page') === '1' ? '@' : 'mail._domainkey';
    return Response.json({ totalPages: 2, items: [{ name, type: 'TXT', data: 'example', ttl: 600 }] });
  });
  const current = await readDnsState(config, { resolveNs: async () => [...servers].reverse() });
  assert.deepEqual(current.records.map(({ name }) => name), [domain, dkim.name]);
  await createDnsRecords(domain, current.target, [config.records[2]]);
  assert.equal(requests.length, 4);
  assert.equal(requests[3].url.pathname, '/v3/domains/zones/example.com/dns-records');
  assert.deepEqual(JSON.parse(requests[3].body), { name: 'mail._domainkey', type: 'TXT', data: dkim.content, ttl: 600 });
});

test('stages records in a pending Cloudflare zone and writes a creation-only batch', async (t) => {
  const previous = process.env.CLOUDFLARE_DNS_TOKEN;
  process.env.CLOUDFLARE_DNS_TOKEN = 'test-value';
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDFLARE_DNS_TOKEN;
    else process.env.CLOUDFLARE_DNS_TOKEN = previous;
  });
  const zoneId = 'a'.repeat(32);
  const zone = { name: domain, id: zoneId, type: 'full', status: 'pending', name_servers: ['ns1.example.net', 'ns2.example.net'] };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, ...options });
    if (url.pathname.endsWith('/zones')) return Response.json({ success: true, result: [zone] });
    if (options.method === 'POST') return Response.json({ success: true, result: {} });
    return Response.json({ success: true, result_info: { total_pages: 1 }, result: [
      { type: 'TXT', name: dkim.name, content: '"v=DKIM1; " "p=example"', ttl: 600 },
    ] });
  });
  const cloudConfig = parseDnsConfig({ ...config, provider: 'cloudflare' });
  const current = await readDnsState(cloudConfig, { resolveNs: async () => ['ns1.domaincontrol.com', 'ns2.domaincontrol.com'] });
  const plan = buildDnsPlan(cloudConfig, current);
  assert.deepEqual(plan.present, [cloudConfig.records[2]]);
  assert.equal(plan.target.status, 'pending');
  await createDnsRecords(domain, current.target, plan.add);
  assert.equal(requests[2].url.pathname, `/client/v4/zones/${zoneId}/dns_records/batch`);
  const { posts, ...otherOperations } = JSON.parse(requests[2].body);
  assert.deepEqual(otherOperations, {});
  assert.equal(posts[1].content, JSON.stringify(spf.content));
  assert.ok(posts.every((record) => record.proxied === false));
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applySite, parseSite, planSite } from '../scripts/site-onboarding.mjs';
import { releaseHostname } from '../scripts/release-hostname.mjs';

const accountId = 'a'.repeat(32);
const zoneId = 'b'.repeat(32);
const oldNs = ['ns1.domaincontrol.com', 'ns2.domaincontrol.com'];
const newNs = ['one.ns.cloudflare.com', 'two.ns.cloudflare.com'];
const site = parseSite({ domain: 'example.com', worker: 'example-shop' });
const template = { name: 'webfactory' };
const mx = { type: 'MX', name: 'example.com', content: 'mx.example.net', priority: 10, ttl: 600 };
const zone = { id: zoneId, account: { id: accountId }, name_servers: newNs };
process.env.CLOUDFLARE_ACCOUNT_ID = accountId;

function providers({ status = 'pending', source = [mx], target = [], hasDs = false, workerExists = false } = {}) {
  const liveNameservers = status === 'active' ? newNs : oldNs;
  return {
    readRegistration: async () => ({ status: 'ACTIVE', nameServers: liveNameservers }),
    findCloudflareZone: async () => ({ ...zone, status }),
    readDnsState: async ({ provider }) => provider === 'godaddy'
      ? { target: { liveNameservers }, records: source }
      : { target: { zoneId, status, liveNameservers, providerNameservers: newNs }, records: target },
    resolveNs: async () => liveNameservers,
    hasDs: async () => hasDs,
    workerExists: async () => workerExists,
  };
}

test('onboarding rejects the company domain, its subdomains and the template Worker name', () => {
  for (const domain of ['zebrabros.com', 'test.zebrabros.com']) {
    assert.throws(() => parseSite({ domain, worker: site.worker }), /reserved for the company/);
  }
  assert.throws(() => parseSite({ domain: site.domain, worker: 'webfactory' }), /distinct Worker name/);
});

test('checks availability only when the account does not own the domain', async () => {
  const plan = await planSite(site, template, {
    readRegistration: async () => null,
    checkAvailability: async (domain) => ({ available: domain === site.domain, indicativePrices: [] }),
  });
  assert.equal(plan.action, 'register-domain');
  assert.equal(plan.available, true);
  await assert.rejects(applySite(plan, undefined), /approved site plan no longer matches/);
});

test('prepares a Cloudflare zone for an already registered domain without a registration action', async () => {
  const plan = await planSite(site, template, { ...providers(), findCloudflareZone: async () => null });
  assert.equal(plan.action, 'create-zone');
  assert.match(plan.planId, /^[a-f0-9]{64}$/);
  await assert.rejects(applySite(plan, '0'.repeat(64)), /approved site plan no longer matches/);
});

test('flags an external delegation when the intended Cloudflare account has no zone', async () => {
  const api = { ...providers({ status: 'active' }), findCloudflareZone: async () => null };
  const plan = await planSite(site, template, api);
  assert.equal(plan.action, 'review-delegation');
  assert.deepEqual(plan.godaddyNameservers, newNs);
  await assert.rejects(applySite(plan, undefined), /approved site plan no longer matches/);
});

test('stages mail DNS before approving delegation and detects drift', async () => {
  const stage = await planSite(site, template, providers());
  assert.equal(stage.action, 'stage-dns');
  assert.deepEqual(stage.add, [mx]);
  const delegate = await planSite(site, template, providers({ target: [mx] }));
  assert.equal(delegate.action, 'delegate');
  assert.deepEqual(delegate.godaddyNameservers, oldNs);
  assert.deepEqual(delegate.nameservers, newNs);
  assert.notEqual(stage.planId, delegate.planId);
  const dnssec = await planSite(site, template, providers({ target: [mx], hasDs: true }));
  assert.equal(dnssec.action, 'review-dnssec');
  assert.equal(dnssec.planId, undefined);
});

test('blocks a delegation with conflicting mail or unsupported source records', async () => {
  for (const options of [
    { target: [{ ...mx, content: 'other.example.net' }] },
    { source: [{ ...mx, type: 'SRV' }] },
  ]) {
    const plan = await planSite(site, template, providers(options));
    assert.equal(plan.action, 'review-dns');
    assert.equal(plan.planId, undefined);
  }
});

test('only configures the intended Worker after Cloudflare is active', async () => {
  const active = providers({ status: 'active' });
  const plan = await planSite(site, template, active);
  assert.equal(plan.action, 'configure-worker');
  const existing = { name: site.worker, routes: [{ pattern: site.hostname, custom_domain: true }] };
  assert.equal((await planSite(site, existing, active)).action, 'publish');
  assert.equal((await planSite(site, template, providers({ status: 'active', workerExists: true }))).action, 'review-worker');
  const parked = { name: site.hostname, type: 'A', content: '192.0.2.1' };
  assert.equal((await planSite(site, template, providers({ status: 'active', target: [parked] }))).action, 'review-hostname');
});

test('plans GitHub setup before changing the hostname for a domain already delegated to Cloudflare', async (t) => {
  const previous = process.env.GODADDY_PAT;
  delete process.env.GODADDY_PAT;
  if (previous !== undefined) t.after(() => { process.env.GODADDY_PAT = previous; });
  const pilot = parseSite({ ...site, repository: 'Example/Shop' });
  assert.throws(() => parseSite({ ...site, repository: 'kin988g/WebFactory' }), /separate from WebFactory/);
  const parked = { name: site.hostname, type: 'A', content: '192.0.2.1' };
  const production = { repositoryId: 123, environmentId: 456, branchStep: 'ready', missingSecrets: ['CLOUDFLARE_API_TOKEN'] };
  const api = {
    ...providers({ status: 'active', target: [parked] }),
    readRegistration: () => assert.fail('Cloudflare is already authoritative'),
    readProduction: async (repository) => {
      assert.equal(repository, 'example/shop');
      return production;
    },
  };
  const plan = await planSite(pilot, template, api);
  assert.equal(plan.action, 'configure-production');
  assert.match(plan.planId, /^[a-f0-9]{64}$/);
  assert.deepEqual(plan.tokenPermissions.zone, ['Zone Read', 'Workers Routes Write']);
  production.missingSecrets = [];
  assert.equal((await planSite(pilot, template, api)).action, 'review-hostname');
});

test('the release selects the configured Custom Domain or a legacy deployment variable', () => {
  const routes = [{ pattern: 'example.com', custom_domain: true }];
  assert.equal(releaseHostname({ routes }), 'example.com');
  assert.equal(releaseHostname({}, 'legacy.example.com'), 'legacy.example.com');
  assert.throws(() => releaseHostname({ routes }, 'stale.example.com'), /must match/);
});

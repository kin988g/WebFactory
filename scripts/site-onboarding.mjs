import { createHash, randomUUID } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { domainPattern, getJson } from './domain-inventory.mjs';
import { compareDnsRecords, normalizeNameservers, parseDnsConfig } from './dns-records.mjs';
import { cloudflare, createDnsRecords, findCloudflareZone, godaddy, readDnsState } from './dns-providers.mjs';
import {
  applyProduction, createRepository, readProduction, verifyCloudflareAccount, workerPermissions, zonePermissions,
} from './site-production.mjs';

const protectedDomain = 'zebrabros.com';
const copyableTypes = new Set(['A', 'AAAA', 'CNAME', 'MX', 'TXT']);
const validDomain = (value) => typeof value === 'string' && value.length <= 253 && domainPattern.test(value);
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function parseSite(config) {
  const { domain, worker, hostname = domain, records = [], repository } = config ?? {};
  if (!validDomain(domain) || !validDomain(hostname) || (hostname !== domain && !hostname.endsWith(`.${domain}`))) {
    throw new Error('Use a lowercase domain and a hostname within it.');
  }
  if (domain === protectedDomain || domain.endsWith(`.${protectedDomain}`)) {
    throw new Error(`${protectedDomain} is reserved for the company and excluded from new-site onboarding.`);
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(worker ?? '') || worker === 'webfactory') {
    throw new Error('Set a distinct Worker name for this site.');
  }
  if (!Array.isArray(records)) throw new Error('Optional records must be an array.');
  if (repository !== undefined && (typeof repository !== 'string' ||
    !/^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i.test(repository) ||
    repository.toLowerCase().endsWith('/webfactory'))) {
    throw new Error('Set repository to the new site GitHub owner/name, separate from WebFactory.');
  }
  return {
    domain, worker, hostname, records: records.length ? parseDnsConfig({ domain, provider: 'cloudflare', records }).records : [],
    ...(repository ? { repository: repository.toLowerCase() } : {}),
  };
}

async function readRegistration(domain) {
  try {
    const result = await godaddy(`/domain-names/${domain}`);
    if (result?.domain?.toLowerCase() !== domain) throw new Error('GoDaddy returned a different domain.');
    return result;
  } catch (error) {
    if (error.status !== 404) throw error;
    return null;
  }
}

async function checkAvailability(domain) {
  const result = await godaddy(`/check-availability?${new URLSearchParams({ domain })}`);
  if (result?.domain?.toLowerCase() !== domain || typeof result.available !== 'boolean') {
    throw new Error('GoDaddy did not return a valid availability result.');
  }
  return { available: result.available, indicativePrices: result.prices ?? [] };
}

async function hasDs(domain) {
  const url = new URL('https://cloudflare-dns.com/dns-query');
  url.search = new URLSearchParams({ name: domain, type: 'DS' });
  const reply = await getJson('Public DNS', url, undefined, { headers: { accept: 'application/dns-json' } });
  if (reply?.Status !== 0 || reply.TC !== false || reply.Question?.[0]?.type !== 43 ||
    reply.Question[0].name?.toLowerCase().replace(/\.$/, '') !== domain) {
    throw new Error('Public DNS did not give a usable DNSSEC delegation answer.');
  }
  return (reply.Answer ?? []).some((answer) => answer.type === 43);
}

async function workerExists(accountId, worker) {
  try {
    await cloudflare(`/accounts/${accountId}/workers/scripts/${worker}/settings`);
    return true;
  } catch (error) {
    if (error.status === 404) return false;
    throw error;
  }
}

function withApproval(plan) {
  return { ...plan, planId: digest(plan) };
}

function dnsPlan(site, target, source = []) {
  const original = source.filter(({ type, name }) => type !== 'SOA' && !(type === 'NS' && name === site.domain));
  const unsupported = original.filter(({ type }) => !copyableTypes.has(type));
  if (unsupported.length) return { blockers: unsupported, add: [] };

  const combined = new Map();
  for (const record of [...original, ...site.records]) {
    const key = JSON.stringify([record.type, record.name, record.content, record.priority]);
    combined.set(key, record);
  }
  const records = [...combined.values()];
  if (!records.length) return { blockers: [], add: [] };
  const config = parseDnsConfig({ domain: site.domain, provider: 'cloudflare', records });
  const { add, conflicts } = compareDnsRecords(config, target);
  return { blockers: conflicts, add };
}

function configurePlan(site, wrangler, records) {
  const routes = wrangler.routes ?? [];
  if (!Array.isArray(routes)) throw new Error('Expected an array of Wrangler routes.');
  if (routes.length === 1 && routes[0]?.pattern === site.hostname && routes[0]?.custom_domain === true &&
    wrangler.name === site.worker) return { action: 'publish' };
  if (routes.length || !['webfactory', site.worker].includes(wrangler.name)) {
    return { action: 'review-worker', reason: 'This checkout already has a different Worker or route.' };
  }
  const blocking = records.filter(({ name, type }) =>
    (name === site.hostname && ['A', 'AAAA', 'CNAME'].includes(type)) ||
    (type === 'NS' && name !== site.domain && (name === site.hostname || site.hostname.endsWith(`.${name}`))));
  if (blocking.length) return { action: 'review-hostname', conflicts: blocking };
  return { action: 'configure-worker', currentWorker: wrangler.name, wranglerHash: digest(wrangler) };
}

const providers = {
  readRegistration, checkAvailability, findCloudflareZone, readDnsState, hasDs, workerExists, readProduction,
  resolveNs: (domain) => new Resolver({ timeout: 3_000, tries: 2 }).resolveNs(domain),
};

export async function planSite(site, wrangler, api = providers) {
  const { domain } = site;
  const checkCloudflareFirst = site.repository && !process.env.GODADDY_PAT;
  const existingZone = checkCloudflareFirst ? await api.findCloudflareZone(domain) : null;
  const observedNameservers = existingZone?.status === 'active' ? normalizeNameservers(await api.resolveNs(domain)) : null;
  const skipRegistrar = observedNameservers && normalizeNameservers(existingZone.name_servers).join() === observedNameservers.join();
  let godaddyNameservers;
  if (!skipRegistrar) {
    const registration = await api.readRegistration(domain);
    if (!registration) return { site, action: 'register-domain', ...await api.checkAvailability(domain) };
    if (registration.status !== 'ACTIVE') return { site, action: 'wait-for-registration', status: registration.status };
    godaddyNameservers = normalizeNameservers(registration.nameServers);
  }

  const zone = checkCloudflareFirst ? existingZone : await api.findCloudflareZone(domain);
  const accountId = zone?.account?.id ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!/^[a-f0-9]{32}$/i.test(accountId ?? '')) {
    throw new Error('Set CLOUDFLARE_ACCOUNT_ID to the target account.');
  }
  if (process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_ACCOUNT_ID.toLowerCase() !== accountId.toLowerCase()) {
    throw new Error('Cloudflare returned a different account.');
  }
  const context = { site, accountId, ...(godaddyNameservers ? { godaddyNameservers } : {}) };
  const usesGoDaddyNameservers = godaddyNameservers?.every((name) => name.endsWith('.domaincontrol.com'));
  if (!zone) {
    if (!usesGoDaddyNameservers) return {
      ...context, action: 'review-delegation',
      reason: 'The domain already uses external nameservers and has no zone in the target Cloudflare account.',
    };
    return withApproval({ ...context, action: 'create-zone' });
  }

  const nameservers = normalizeNameservers(zone.name_servers);
  const liveNameservers = observedNameservers ?? normalizeNameservers(await api.resolveNs(domain));
  const cloudflareIsAuthoritative = zone.status === 'active' && nameservers.join() === liveNameservers.join();
  const target = { ...context, zoneId: zone.id, nameservers };
  if (godaddyNameservers && (godaddyNameservers.join() !== liveNameservers.join() ||
    (zone.status === 'pending' && godaddyNameservers.join() === nameservers.join()))) {
    return { ...target, liveNameservers, action: 'wait-for-delegation' };
  }

  const targetState = await api.readDnsState({ domain, provider: 'cloudflare' });
  if (targetState.target.zoneId !== zone.id || targetState.target.status !== zone.status ||
    targetState.target.providerNameservers.join() !== nameservers.join() ||
    targetState.target.liveNameservers.join() !== liveNameservers.join()) {
    throw new Error('The Cloudflare zone or delegation changed. Run the plan again.');
  }
  if (cloudflareIsAuthoritative) {
    const changes = dnsPlan(site, targetState.records);
    if (changes.blockers.length) return { ...target, action: 'review-dns', ...changes };
    if (changes.add.length) return withApproval({ ...target, action: 'stage-dns', ...changes });
    const worker = configurePlan(site, wrangler, targetState.records);
    if (worker.action === 'configure-worker' && wrangler.name !== site.worker && await api.workerExists(accountId, site.worker)) {
      return { ...target, action: 'review-worker', reason: 'That Worker name is already in use in the target account.' };
    }
    if (site.repository && worker.action !== 'review-worker') {
      const production = await api.readProduction(site.repository);
      if (production.branchStep === 'create-repository') return withApproval({
        ...target, action: 'create-repository', visibility: 'public', installationId: production.installationId,
      });
      if (production.branchStep === 'review') return {
        ...target, action: 'review-production', production,
        reason: 'The existing GitHub production rules do not match a main-only release.',
      };
      if (production.branchStep !== 'ready' || production.missingSecrets.length) {
        return withApproval({
          ...target, action: 'configure-production', production,
          ...(production.missingSecrets.includes('CLOUDFLARE_API_TOKEN')
            ? { tokenPermissions: { account: workerPermissions, zone: zonePermissions } } : {}),
        });
      }
    }
    return worker.action === 'configure-worker' ? withApproval({ ...target, ...worker }) : { ...target, ...worker };
  }
  if (zone.status !== 'pending' || !usesGoDaddyNameservers) {
    return { ...target, action: 'review-delegation', liveNameservers };
  }

  const source = await api.readDnsState({ domain, provider: 'godaddy' });
  if (source.target.liveNameservers.join() !== liveNameservers.join()) {
    throw new Error('The original nameservers changed. Run the plan again.');
  }
  const changes = dnsPlan(site, targetState.records, source.records);
  if (changes.blockers.length) return { ...target, action: 'review-dns', ...changes };
  if (changes.add.length) return withApproval({ ...target, action: 'stage-dns', ...changes });
  if (await api.hasDs(domain)) return { ...target, action: 'review-dnssec' };
  return withApproval({ ...target, action: 'delegate', originalRecords: source.records, stagedRecords: targetState.records });
}

async function updateWrangler({ site, wranglerHash }) {
  const path = 'wrangler.json';
  const before = JSON.parse(await readFile(path, 'utf8'));
  if (digest(before) !== wranglerHash) {
    throw new Error('wrangler.json changed. Run the plan again.');
  }
  const after = { ...before, name: site.worker, routes: [{ pattern: site.hostname, custom_domain: true }] };
  const temporary = `.${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(after, null, 2)}\n`, { flag: 'wx' });
  try {
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function backupDelegation(plan) {
  const directory = '.webfactory/site-onboarding';
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = `${directory}/${plan.site.domain}-${plan.planId}.json`;
  const content = `${JSON.stringify(plan, null, 2)}\n`;
  try {
    await writeFile(path, content, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST' || await readFile(path, 'utf8') !== content) throw error;
  }
  return path;
}

export async function applySite(plan, approved) {
  if (!plan.planId || approved !== plan.planId) throw new Error('The approved site plan no longer matches. Run plan again.');
  const { site, action } = plan;
  switch (action) {
    case 'create-zone': {
      const { result } = await cloudflare('/zones', {
        method: 'POST', body: { name: site.domain, account: { id: plan.accountId }, type: 'full' },
      });
      return { action, domain: site.domain, status: result.status, nameservers: result.name_servers };
    }
    case 'stage-dns':
      await createDnsRecords(site.domain, { provider: 'cloudflare', zoneId: plan.zoneId }, plan.add);
      return { action, domain: site.domain, added: plan.add.length };
    case 'delegate': {
      const backup = await backupDelegation(plan);
      const result = await godaddy(`/domain-names/${site.domain}/nameservers`, {
        method: 'PUT', body: plan.nameservers, headers: { 'idempotency-key': plan.planId },
      });
      if (result?.domain !== site.domain || !result.operationId || result.status === 'FAILED') {
        throw new Error('GoDaddy did not confirm the nameserver change request. Check the registrar and run plan again.');
      }
      return { action, domain: site.domain, operationId: result.operationId, status: result.status, backup };
    }
    case 'configure-worker':
      await updateWrangler(plan);
      return { action, domain: site.domain, hostname: site.hostname, worker: site.worker };
    case 'configure-production':
      return { action, ...await applyProduction(plan) };
    case 'create-repository':
      return { action, ...await createRepository(plan) };
    default:
      throw new Error('The current site plan has no approved action to apply.');
  }
}

async function main() {
  const [action, path, ...options] = process.argv.slice(2);
  if (action === 'verify-cloudflare' && !path) {
    console.log(JSON.stringify(await verifyCloudflareAccount(), null, 2));
    return;
  }
  if (action === 'verify-godaddy' && validDomain(path) && !options.length) {
    const registration = await readRegistration(path);
    if (!registration) throw new Error(`GoDaddy did not find ${path} in this account.`);
    console.log(JSON.stringify({
      domain: path, status: registration.status, nameservers: normalizeNameservers(registration.nameServers),
    }, null, 2));
    return;
  }
  const isPlan = action === 'plan' && options.length === 0;
  const isApply = action === 'apply' && options.length === 2 && options[0] === '--confirm' && /^[a-f0-9]{64}$/.test(options[1]);
  if (!path || !(isPlan || isApply)) {
    throw new Error('Usage: npm run site:onboard -- verify-cloudflare | verify-godaddy <domain> | plan <site.json> | apply <site.json> --confirm <planId>');
  }
  const site = parseSite(JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')));
  const wrangler = JSON.parse(await readFile('wrangler.json', 'utf8'));
  const plan = await planSite(site, wrangler);
  console.log(JSON.stringify(isPlan ? plan : await applySite(plan, options[1]), null, 2));
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

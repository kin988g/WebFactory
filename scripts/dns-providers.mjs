import { Resolver } from 'node:dns/promises';
import { getJson } from './domain-inventory.mjs';
import { decodeTxt, dnsName, normalizeNameservers, recordContent } from './dns-records.mjs';

const cloudflareBase = 'https://api.cloudflare.com/client/v4';
const godaddyBase = 'https://api.godaddy.com/v3/domains';

function bearer(variable) {
  const token = process.env[variable];
  if (!token) throw new Error(`Set ${variable} using your local secret configuration.`);
  return `Bearer ${token}`;
}

export async function cloudflare(path, options) {
  const result = await getJson('Cloudflare DNS', new URL(cloudflareBase + path),
    bearer('CLOUDFLARE_DNS_TOKEN'), options);
  if (result?.success !== true) throw new Error('Cloudflare DNS did not confirm the operation.');
  return result;
}

export function godaddy(path, options) {
  return getJson('GoDaddy DNS', new URL(godaddyBase + path), bearer('GODADDY_PAT'), options);
}

async function listPages(readPage) {
  const records = [];
  for (let page = 1; ; page++) {
    const { items, totalPages } = await readPage(page);
    if (!Array.isArray(items) || !Number.isSafeInteger(totalPages) || totalPages < 0 ||
      (totalPages > page && !items.length)) {
      throw new Error('The DNS provider returned incomplete pagination data.');
    }
    records.push(...items);
    if (page >= totalPages) return records;
  }
}

function normalizeRecord({ name, type, content, ttl, priority, proxied }) {
  if (typeof name !== 'string' || typeof type !== 'string' || typeof content !== 'string' ||
    type === 'MX' && !Number.isInteger(priority)) {
    throw new Error('The DNS provider returned an incomplete record.');
  }
  const record = { name: dnsName(name), type, content: recordContent(type, content), ttl };
  if (type === 'MX') record.priority = priority;
  if (proxied === true) record.proxied = true;
  return record;
}

export async function findCloudflareZone(domain) {
  const query = new URLSearchParams({ name: domain });
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (accountId) {
    if (!/^[a-f0-9]{32}$/i.test(accountId)) throw new Error('CLOUDFLARE_ACCOUNT_ID needs a 32-character account ID.');
    query.set('account.id', accountId);
  }
  const { result } = await cloudflare(`/zones?${query}`);
  if (Array.isArray(result) && result.length === 0) return null;
  if (!Array.isArray(result) || result.length !== 1 || result[0]?.name !== domain ||
    !/^[a-f0-9]{32}$/.test(result[0]?.id ?? '') || result[0]?.type !== 'full') {
    throw new Error(`Expected one Cloudflare full DNS zone for ${domain}. Check the zone and token scope.`);
  }
  return result[0];
}

async function readCloudflareState(domain, liveNameservers) {
  const zone = await findCloudflareZone(domain);
  if (!zone) throw new Error(`No Cloudflare zone was found for ${domain}.`);
  const { id, status, name_servers: nameservers } = zone;
  const providerNameservers = normalizeNameservers(nameservers);
  const isAuthoritative = providerNameservers.join() === liveNameservers.join();
  if (!(status === 'active' && isAuthoritative || status === 'pending' && !isAuthoritative)) {
    throw new Error('Cloudflare zone status and public nameserver delegation do not agree.');
  }

  const records = await listPages(async (page) => {
    const response = await cloudflare(`/zones/${id}/dns_records?page=${page}&per_page=100`);
    const { total_pages, total_count, per_page } = response.result_info ?? {};
    return { items: response.result, totalPages: total_pages ?? Math.ceil(total_count / per_page) };
  });
  return {
    target: { provider: 'cloudflare', zoneId: id, status, providerNameservers, liveNameservers },
    records: records.map((record) => normalizeRecord({
      ...record,
      content: record.type === 'TXT' && typeof record.content === 'string' ? decodeTxt(record.content) : record.content,
    })),
  };
}

async function readGoDaddyState(domain, liveNameservers) {
  const registration = await godaddy(`/domain-names/${domain}`);
  if (registration?.domain?.toLowerCase() !== domain || registration.status !== 'ACTIVE') {
    throw new Error(`GoDaddy did not confirm an active registration for ${domain}.`);
  }
  const providerNameservers = normalizeNameservers(registration.nameServers);
  if (providerNameservers.join() !== liveNameservers.join() ||
    !providerNameservers.every((name) => name.endsWith('.domaincontrol.com'))) {
    throw new Error('The selected zone is not delegated to GoDaddy DNS.');
  }
  const records = await listPages(async (page) => {
    const result = await godaddy(`/zones/${domain}/dns-records?page=${page}&pageSize=100&totalRequired=true`);
    return { items: result?.items, totalPages: result?.totalPages };
  });
  return {
    target: { provider: 'godaddy', status: 'active', providerNameservers, liveNameservers },
    records: records.map((record) => normalizeRecord({
      ...record,
      name: record.name === '@' ? domain : typeof record.name === 'string' ? `${record.name}.${domain}` : undefined,
      content: record.data,
    })),
  };
}

export async function readDnsState({ domain, provider, nameservers }, resolver = new Resolver({ timeout: 3_000, tries: 2 })) {
  const liveNameservers = normalizeNameservers(await resolver.resolveNs(domain));
  const state = await (provider === 'cloudflare' ? readCloudflareState(domain, liveNameservers) : readGoDaddyState(domain, liveNameservers));
  if (nameservers && nameservers.join() !== state.target.providerNameservers.join()) {
    throw new Error('The target zone does not have the configured nameservers.');
  }
  return state;
}

export async function createDnsRecords(domain, target, records) {
  if (!records.length) return;
  if (target.provider === 'cloudflare') {
    const posts = records.map((record) => ({
      ...record,
      content: record.type === 'TXT' ? JSON.stringify(record.content) : record.content,
      proxied: false,
    }));
    await cloudflare(`/zones/${target.zoneId}/dns_records/batch`, { method: 'POST', body: { posts } });
    return;
  }

  for (const { type, name, content, ttl, priority } of records) {
    const relativeName = name === domain ? '@' : name.slice(0, -(domain.length + 1));
    await godaddy(`/zones/${domain}/dns-records`, {
      method: 'POST', body: { name: relativeName, type, data: content, ttl, priority },
    });
  }
}

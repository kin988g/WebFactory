import { isIP } from 'node:net';
import { domainPattern } from './domain-inventory.mjs';

const recordTypes = new Set(['A', 'AAAA', 'CNAME', 'MX', 'TXT']);
const ownerLabel = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;

export function dnsName(name) {
  return name.toLowerCase().replace(/\.$/, '');
}

export function normalizeNameservers(values) {
  if (!Array.isArray(values) || !values.length ||
    values.some((value) => typeof value !== 'string' || !domainPattern.test(dnsName(value)))) {
    throw new Error('Expected a list of valid nameservers.');
  }
  return [...new Set(values.map(dnsName))].sort();
}

export function recordContent(type, value) {
  if (type === 'MX' || type === 'CNAME') return value === '.' ? value : dnsName(value);
  if (type === 'AAAA') return new URL(`http://[${value}]/`).hostname.slice(1, -1);
  return value;
}

export function decodeTxt(value) {
  if (!/^("(?:[^"\\]|\\.)*"\s*)+$/.test(value)) return value;
  return Array.from(value.matchAll(/"((?:[^"\\]|\\.)*)"/g), ([, chunk]) =>
    chunk.replace(/\\(\d{3}|.)/g, (_, escaped) =>
      escaped.length === 3 ? String.fromCharCode(Number(escaped)) : escaped)).join('');
}

function recordKey({ name, type, content, priority }) {
  return JSON.stringify([name, type, content, priority ?? null]);
}

function recordSet({ name, type, content }) {
  if (type !== 'TXT') return type;
  if (name.includes('._domainkey.')) return 'DKIM';
  if (/^v=spf1(?:\s|$)/i.test(content)) return 'SPF';
  if (/^v=dmarc1\s*(?:;|$)/i.test(content)) return 'DMARC';
  if (/^zoho-verification=/i.test(content)) return 'Zoho verification';
  return `TXT ${content}`;
}

export function parseDnsConfig(config) {
  const { domain, provider, records, nameservers } = config ?? {};
  if (typeof domain !== 'string' || domain.length > 253 || !domainPattern.test(domain)) {
    throw new Error('Set domain to a lowercase DNS zone name.');
  }
  if (provider !== 'godaddy' && provider !== 'cloudflare') {
    throw new Error('Set provider to godaddy or cloudflare.');
  }
  if (!Array.isArray(records) || records.length === 0) throw new Error('Provide at least one DNS record.');

  const desired = records.map((record, index) => {
    const { name, type, content, priority, ttl = 600 } = record ?? {};
    const owner = name === '@' ? domain : typeof name === 'string' ? dnsName(name) : '';
    const minimumTtl = provider === 'godaddy' ? 600 : 60;
    if (!recordTypes.has(type) || owner.length > 253 || !owner.split('.').every((label) => ownerLabel.test(label)) ||
      (owner !== domain && !owner.endsWith(`.${domain}`))) {
      throw new Error(`Record ${index + 1} needs a supported type and a name within ${domain}.`);
    }
    if (!Number.isInteger(ttl) || (ttl !== 1 || provider !== 'cloudflare') && (ttl < minimumTtl || ttl > 86_400)) {
      throw new Error(`Record ${index + 1} has a TTL outside the ${provider} range.`);
    }
    if (typeof content !== 'string' || !content.trim() || /[\x00-\x1f\x7f]/.test(content)) {
      throw new Error(`Record ${index + 1} needs a nonempty content value.`);
    }
    if (type === 'MX' && (!Number.isInteger(priority) || priority < 0 || priority > 65_535)) {
      throw new Error(`Record ${index + 1} needs an MX priority between 0 and 65535.`);
    }
    const destination = dnsName(content);
    const validCname = destination.length <= 253 && destination.includes('.') &&
      destination.split('.').every((label) => ownerLabel.test(label));
    if (type === 'MX' && (destination.length > 253 || !domainPattern.test(destination)) ||
      type === 'CNAME' && !validCname ||
      type === 'A' && isIP(content) !== 4 || type === 'AAAA' && isIP(content) !== 6 ||
      type === 'CNAME' && (owner === domain || owner === destination) ||
      type === 'TXT' && provider === 'godaddy' && content.length > 512) {
      throw new Error(`Record ${index + 1} has an unsupported ${type} value or name.`);
    }
    const normalized = { name: owner, type, content: recordContent(type, content), ttl };
    if (type === 'MX') normalized.priority = priority;
    return normalized;
  });

  for (const record of desired) {
    const recordsAtName = desired.filter(({ name }) => name === record.name);
    if (recordsAtName.filter((other) => recordKey(other) === recordKey(record)).length > 1 ||
      record.type === 'CNAME' && recordsAtName.length > 1 ||
      record.type === 'TXT' && recordsAtName.filter((other) => recordSet(other) === recordSet(record)).length > 1) {
      throw new Error(`The configuration has duplicate or incompatible records at ${record.name}.`);
    }
  }
  return { domain, provider, records: desired, ...(nameservers === undefined ? {} : { nameservers: normalizeNameservers(nameservers) }) };
}

export function compareDnsRecords({ domain, records }, existing) {
  const desired = new Set(records.map(recordKey));
  const names = new Set(records.map(({ name }) => name));
  const snapshot = existing.filter(({ name, type }) => names.has(name) || type === 'NS' && name !== domain &&
    [...names].some((owner) => owner.endsWith(`.${name}`)));
  snapshot.sort((first, second) => recordKey(first).localeCompare(recordKey(second)));

  const conflicts = snapshot.filter((current) => {
    if (current.type === 'NS' && current.name !== domain) return true;
    if (desired.has(recordKey(current))) return current.proxied === true;
    return records.some((record) => record.name === current.name &&
      (record.type === 'CNAME' || current.type === 'CNAME' || recordSet(record) === recordSet(current)));
  });
  const seen = new Set(snapshot.map(recordKey));
  const present = records.filter((record) => seen.has(recordKey(record)));
  const add = records.filter((record) => !seen.has(recordKey(record)));
  return { snapshot, present, add, conflicts };
}

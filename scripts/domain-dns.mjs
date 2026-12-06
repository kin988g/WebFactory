import { createHash } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { readZohoMail } from './domain-inventory.mjs';
import { compareDnsRecords, normalizeNameservers, parseDnsConfig, recordContent } from './dns-records.mjs';
import { createDnsRecords, readDnsState } from './dns-providers.mjs';

export function buildDnsPlan(config, { target, records }) {
  const { snapshot, ...changes } = compareDnsRecords(config, records);
  const planId = createHash('sha256').update(JSON.stringify({ config, target, snapshot })).digest('hex');
  return { domain: config.domain, target, ...changes, planId };
}

export async function applyDnsPlan(config, planId, { read = readDnsState, create = createDnsRecords } = {}) {
  const plan = buildDnsPlan(config, await read(config));
  if (plan.conflicts.length) throw new Error('The zone has conflicting records. Run plan and review the conflicts.');
  if (plan.planId !== planId) throw new Error('The approved plan no longer matches. Run plan again before applying.');
  if (!plan.add.length) return plan;

  try {
    await create(config.domain, plan.target, plan.add);
  } catch (error) {
    throw new Error(`${error.message} Run plan again to see which changes reached the provider.`);
  }
  const current = buildDnsPlan(config, await read(config));
  if (current.add.length || current.conflicts.length) {
    throw new Error('The provider does not yet show the expected records. Run plan to inspect the current state.');
  }
  return current;
}

async function resolveRecords(resolver, name, type) {
  try {
    const answers = await resolver.resolve(name, type);
    return answers.map((answer) => {
      if (type === 'MX') return { name, type, content: recordContent(type, answer.exchange), priority: answer.priority };
      const content = type === 'TXT' ? answer.join('') : recordContent(type, answer);
      return { name, type, content };
    });
  } catch (error) {
    if (error.code === 'ENODATA' || error.code === 'ENOTFOUND') return [];
    throw new Error(`Resolving ${type} at ${name} failed (${error.code ?? error.name}).`);
  }
}

export async function verifyPublicDns(config, resolver = new Resolver({ timeout: 3_000, tries: 2 })) {
  const lookups = new Map();
  for (const { name, type } of config.records) {
    lookups.set(`${name}/${type}`, { name, type });
    if (type !== 'CNAME') lookups.set(`${name}/CNAME`, { name, type: 'CNAME' });
  }
  const [nameservers, ...answers] = await Promise.all([
    resolver.resolveNs(config.domain),
    ...Array.from(lookups.values(), ({ name, type }) => resolveRecords(resolver, name, type)),
  ]);
  const { add: missing, conflicts } = compareDnsRecords(config, answers.flat());
  const liveNameservers = normalizeNameservers(nameservers);
  const delegation = config.nameservers ? {
    expectedNameservers: config.nameservers,
    delegationMatches: config.nameservers.join() === liveNameservers.join(),
  } : {};
  return { domain: config.domain, nameservers: liveNameservers, ...delegation, missing, conflicts };
}

async function verifyZoho(config) {
  const status = await readZohoMail(config.domain);
  const mx = config.records.some(({ name, type }) => name === config.domain && type === 'MX');
  const spf = config.records.some(({ name, type, content }) =>
    name === config.domain && type === 'TXT' && /^v=spf1(?:\s|$)/i.test(content));
  const selectors = config.records.filter(({ name, type }) => type === 'TXT' && name.endsWith(`._domainkey.${config.domain}`))
    .map(({ name }) => name.slice(0, -`._domainkey.${config.domain}`.length));
  const checks = [
    ['ownership', status.verificationStatus],
    ...(mx ? [['mail hosting', status.mailHostingEnabled], ['MX', status.mxStatus]] : []),
    ...(spf ? [['SPF', status.spfStatus]] : []),
    ...selectors.map((selector) => [`DKIM ${selector}`, status.dkimSelectors.find((entry) => entry.selector === selector)?.isVerified]),
  ];
  const unverified = checks.filter(([, value]) => ![true, 'true', 'verified'].includes(value)).map(([check]) => check);
  return { ...status, unverified };
}

async function main() {
  const [action, path, ...options] = process.argv.slice(2);
  const isPlan = action === 'plan' && !options.length;
  const isApply = action === 'apply' && options.length === 2 && options[0] === '--confirm' && /^[a-f0-9]{64}$/.test(options[1]);
  const isVerify = action === 'verify' && (!options.length || options.length === 1 && options[0] === '--zoho');
  if (!path || !(isPlan || isApply || isVerify)) {
    throw new Error('Usage: npm run domain:dns -- plan <config.json> | apply <config.json> --confirm <planId> | verify <config.json> [--zoho]');
  }

  const config = parseDnsConfig(JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')));
  if (isVerify) {
    const report = await verifyPublicDns(config);
    if (options[0] === '--zoho') report.zoho = await verifyZoho(config);
    console.log(JSON.stringify(report, null, 2));
    if (report.delegationMatches === false || report.missing.length || report.conflicts.length || report.zoho?.unverified.length) {
      process.exitCode = 1;
    }
    return;
  }

  const plan = isPlan ? buildDnsPlan(config, await readDnsState(config)) : await applyDnsPlan(config, options[1]);
  console.log(JSON.stringify(plan, null, 2));
  if (plan.conflicts.length) process.exitCode = 1;
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

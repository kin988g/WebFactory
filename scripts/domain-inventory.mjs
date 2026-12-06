import { Resolver } from 'node:dns/promises';
import { mkdir, writeFile } from 'node:fs/promises';

export const domainPattern = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const zohoHostPattern = /^mail\.zoho\.(com|eu|in|com\.au|ca|sa|jp|ae|com\.cn|uk|sg)$/;

export async function getJson(provider, url, authorization, { method = 'GET', body, headers = {} } = {}) {
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        accept: 'application/json',
        ...(authorization ? { authorization } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error(`${provider} connection failed. Check network access to ${url.hostname}.`);
  }

  if (!response.ok) {
    await response.body?.cancel();
    const error = new Error(`${provider} returned HTTP ${response.status}. Check the account credentials and API access.`);
    error.status = response.status;
    throw error;
  }

  if (response.status === 204) return null;
  try {
    return await response.json();
  } catch {
    throw new Error(`${provider} did not return a valid JSON response.`);
  }
}

async function readGoDaddy(domain) {
  const { GODADDY_API_KEY: key, GODADDY_API_SECRET: secret } = process.env;
  if (!key || !secret) {
    throw new Error('Set GODADDY_API_KEY and GODADDY_API_SECRET from the GoDaddy production account.');
  }

  const endpoint = `https://api.godaddy.com/v1/domains/${domain}`;
  const authorization = `sso-key ${key}:${secret}`;
  const [registration, records] = await Promise.all([
    getJson('GoDaddy domain', new URL(endpoint), authorization),
    getJson('GoDaddy DNS', new URL(`${endpoint}/records`), authorization),
  ]);

  if (registration?.domain?.toLowerCase() !== domain || !Array.isArray(registration.nameServers)) {
    throw new Error('GoDaddy returned unexpected registration details.');
  }
  if (!Array.isArray(records) || records.some((record) =>
    typeof record?.name !== 'string' || typeof record.type !== 'string' || typeof record.data !== 'string')) {
    throw new Error('GoDaddy returned unexpected DNS records.');
  }

  return { nameservers: registration.nameServers, records };
}

export async function readZohoMail(domain) {
  const { ZOHO_MAIL_ORG_ID: organization, ZOHO_MAIL_ACCESS_TOKEN: token,
    ZOHO_MAIL_API_HOST: host = 'mail.zoho.com' } = process.env;
  if (!/^\d+$/.test(organization ?? '') || !token) {
    throw new Error('Set ZOHO_MAIL_ORG_ID and an access token with ZohoMail.organization.domains.READ.');
  }
  if (!zohoHostPattern.test(host)) {
    throw new Error('Set ZOHO_MAIL_API_HOST to the official mail.zoho host for your data center.');
  }

  const endpoint = new URL(`https://${host}/api/organization/${organization}/domains/${domain}`);
  const body = await getJson('Zoho Mail domain', endpoint, `Zoho-oauthtoken ${token}`);
  const data = body?.data;

  if (body?.status?.code !== 200 || data?.domainName?.toLowerCase() !== domain) {
    throw new Error('Zoho Mail did not confirm access to the requested organization domain.');
  }

  return {
    mailHostingEnabled: data.mailHostingEnabled,
    verificationStatus: data.verificationStatus,
    mxStatus: data.mxstatus,
    spfStatus: data.spfstatus,
    dkimStatus: data.dkimstatus,
    dkimSelectors: (data.dkimDetailList ?? []).map(({ selector, isVerified }) => ({ selector, isVerified })),
  };
}

async function main() {
  const [domain, ...extraArgs] = process.argv.slice(2);
  if (extraArgs.length || !domain || domain.length > 253 || !domainPattern.test(domain)) {
    throw new Error('Usage: npm run domain:inventory -- <lowercase-domain>');
  }

  const checkedAt = new Date().toISOString();
  const resolver = new Resolver({ timeout: 3_000, tries: 1 });
  const checks = [
    ['godaddy', readGoDaddy(domain)],
    ['zohoMail', readZohoMail(domain)],
    ['publicNameservers', resolver.resolveNs(domain)],
  ];
  const results = await Promise.allSettled(checks.map(([, check]) => check));
  const inventory = { domain, checkedAt, failures: [] };

  for (const [index, result] of results.entries()) {
    const [provider] = checks[index];
    if (result.status === 'fulfilled') {
      inventory[provider] = result.value;
    } else {
      inventory.failures.push(provider);
      console.error(`${provider}: ${result.reason.message}`);
    }
  }

  if (inventory.failures.length < checks.length) {
    const directory = '.webfactory/domain-inventory';
    const path = `${directory}/${domain}-${checkedAt.replaceAll(':', '-')}.json`;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(path, `${JSON.stringify(inventory, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    console.log(`Saved domain inventory to ${path}`);
  }

  if (inventory.failures.length) process.exitCode = 1;
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

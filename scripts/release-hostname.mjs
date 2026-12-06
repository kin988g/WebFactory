import { readFile } from 'node:fs/promises';

export function releaseHostname(wrangler, override = '') {
  const domains = (wrangler.routes ?? []).filter((route) => route?.custom_domain === true)
    .map(({ pattern }) => pattern);
  if (override && domains.length && !domains.includes(override)) {
    throw new Error('WEBFACTORY_CUSTOM_DOMAIN must match a Custom Domain in wrangler.json.');
  }
  if (!override && domains.length > 1) {
    throw new Error('Set WEBFACTORY_CUSTOM_DOMAIN to select a hostname when the Worker has several Custom Domains.');
  }
  return override || domains[0] || '';
}

if (import.meta.main) {
  try {
    const wrangler = JSON.parse(await readFile('wrangler.json', 'utf8'));
    process.stdout.write(releaseHostname(wrangler, process.env.CUSTOM_DOMAIN));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

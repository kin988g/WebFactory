import { setTimeout as delay } from 'node:timers/promises';

export async function verifyRelease(siteUrl, expectedCommit) {
  const requestOptions = {
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  };
  const home = await fetch(new URL('/', siteUrl), requestOptions);
  const homeType = home.headers.get('content-type') ?? '';
  const markup = await home.text();

  if (home.status !== 200 || !homeType.startsWith('text/html') || !markup.trim()) {
    throw new Error(`Expected a non-empty HTML homepage. Received HTTP ${home.status} (${homeType}).`);
  }

  const versionUrl = new URL('/version.json', siteUrl);
  versionUrl.searchParams.set('commit', expectedCommit);
  const version = await fetch(versionUrl, requestOptions);
  const versionType = version.headers.get('content-type') ?? '';

  if (version.status !== 200 || !versionType.startsWith('application/json')) {
    await version.body?.cancel();
    throw new Error(`Expected a JSON version response. Received HTTP ${version.status} (${versionType}).`);
  }

  const deployed = await version.json();
  if (deployed?.commit !== expectedCommit) {
    throw new Error(`Expected release ${expectedCommit}, received ${JSON.stringify(deployed?.commit)}.`);
  }
}

async function main() {
  const [address, expectedCommit] = process.argv.slice(2);
  if (!address || !/^(local|[0-9a-f]{40})$/.test(expectedCommit ?? '')) {
    throw new Error('Usage: npm run verify -- <site-origin> <full-commit-sha|local>');
  }

  const site = new URL(address);
  const localHttp = site.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(site.hostname);
  if ((!localHttp && site.protocol !== 'https:') || site.username || site.password ||
      site.pathname !== '/' || site.search || site.hash) {
    throw new Error('Pass an HTTPS site origin or a loopback HTTP origin without a path or credentials.');
  }

  const attempts = localHttp ? 1 : 6;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await verifyRelease(site, expectedCommit);
      console.log(`Verified ${expectedCommit} at ${site.origin}`);
      return;
    } catch (error) {
      if (attempt === attempts) throw error;
      console.warn(`Attempt ${attempt}/${attempts} failed: ${error.message}`);
      await delay(5_000);
    }
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

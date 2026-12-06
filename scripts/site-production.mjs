import { mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sodium from 'libsodium-wrappers';
import { getJson } from './domain-inventory.mjs';
import { cloudflare } from './dns-providers.mjs';
import { github, repositoryInstallation } from './github-app.mjs';

const accountSecret = 'CLOUDFLARE_ACCOUNT_ID';
const deploySecret = 'CLOUDFLARE_API_TOKEN';
const productionPath = (repository) => `/repos/${repository}/environments/production`;
const accountScope = 'com.cloudflare.api.account';
const zoneScope = `${accountScope}.zone`;
export const workerPermissions = ['Workers Scripts Write'];
export const zonePermissions = ['Zone Read', 'Workers Routes Write'];

function credential(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} using your local secret configuration.`);
  return `Bearer ${value}`;
}

async function tokenApi(path, options) {
  const data = await getJson('Cloudflare token provisioning', new URL(`https://api.cloudflare.com/client/v4${path}`),
    credential('CLOUDFLARE_PROVISIONING_TOKEN'), options);
  if (data?.success !== true) throw new Error('Cloudflare did not confirm the token operation.');
  return data;
}

async function getIfPresent(api, path) {
  try {
    return await api(path);
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

export async function verifyCloudflareAccount(accountId = process.env.CLOUDFLARE_ACCOUNT_ID, dns = cloudflare, provisioning = tokenApi) {
  if (!/^[a-f0-9]{32}$/i.test(accountId ?? '')) throw new Error('Set CLOUDFLARE_ACCOUNT_ID to the target account.');
  const accountPath = `/accounts/${accountId}`;
  const verifyPath = `${accountPath}/tokens/verify`;
  const [dnsToken, provisioningToken, zones, workers, subdomain, groups] = await Promise.all([
    dns(verifyPath),
    provisioning(verifyPath),
    dns(`/zones?account.id=${accountId}&per_page=5`),
    dns(`${accountPath}/workers/scripts`),
    getIfPresent(dns, `${accountPath}/workers/subdomain`),
    provisioning(`${accountPath}/tokens/permission_groups`),
  ]);
  if (dnsToken.result?.status !== 'active' || provisioningToken.result?.status !== 'active' ||
    !Array.isArray(zones.result) || !Array.isArray(workers.result)) {
    throw new Error('Cloudflare did not confirm both active tokens and access to zones and Workers.');
  }
  const names = (groups.result ?? []).filter((group) => group.is_selectable === true).map((group) => group.name);
  if (![...workerPermissions, ...zonePermissions].every((name) => names.includes(name))) {
    throw new Error('The Cloudflare provisioning token cannot select all site deployment permissions.');
  }
  return {
    accountId,
    dnsToken: 'active',
    provisioningToken: 'active',
    workersSubdomain: subdomain?.result?.subdomain || null,
  };
}

async function missingSecrets(api, path) {
  const names = [accountSecret, deploySecret];
  const entries = await Promise.all(names.map((name) => getIfPresent(api, `${path}/secrets/${name}`)));
  return names.filter((name, index) => {
    if (!entries[index]) return true;
    if (entries[index].name !== name) throw new Error('GitHub returned different environment secret metadata.');
    return false;
  });
}

export async function readProduction(repository, api = github, getInstallation = repositoryInstallation) {
  const repo = await getIfPresent(api, `/repos/${repository}`);
  if (!repo) {
    const installation = await getInstallation();
    if (installation?.owner !== repository.split('/')[0]) {
      throw new Error('The site repository is missing. Configure the GitHub App for the site organization or create the repository first.');
    }
    return { branchStep: 'create-repository', installationId: installation.installationId };
  }
  if (repo?.full_name?.toLowerCase() !== repository || repo.default_branch !== 'main' ||
    !Number.isSafeInteger(repo.id) || repo.id <= 0) {
    throw new Error('GitHub did not confirm the requested repository with main as its default branch.');
  }
  const path = productionPath(repository);
  const environment = await getIfPresent(api, path);
  if (!environment) return {
    repositoryId: repo.id, environmentId: null, branchStep: 'create', missingSecrets: [accountSecret, deploySecret],
  };
  if (environment.name !== 'production' || !Number.isSafeInteger(environment.id) ||
    !Array.isArray(environment.protection_rules)) {
    throw new Error('GitHub did not confirm the requested production environment.');
  }

  const policy = environment.deployment_branch_policy;
  let branchStep = 'review';
  if (policy === null && !environment.protection_rules.length) branchStep = 'select';
  if (policy?.custom_branch_policies === true && policy.protected_branches === false) {
    const { branch_policies: rules, total_count: count } = await api(`${path}/deployment-branch-policies?per_page=100`);
    if (count === 0 && rules?.length === 0) branchStep = 'add-main';
    if (count === 1 && rules?.length === 1 && rules[0].name === 'main' && rules[0].type === 'branch') {
      branchStep = 'ready';
    }
  }
  return {
    repositoryId: repo.id, environmentId: environment.id, branchStep,
    missingSecrets: branchStep === 'review' ? [] : await missingSecrets(api, path),
  };
}

export async function createRepository(plan, api = github, getInstallation = repositoryInstallation) {
  const { repository } = plan.site;
  const [owner, name] = repository.split('/');
  const installation = await getInstallation();
  if (plan.visibility !== 'public' || installation?.owner !== owner ||
    installation.installationId !== plan.installationId) {
    throw new Error('The current GitHub App installation does not match the approved repository plan.');
  }
  if (await getIfPresent(api, `/repos/${repository}`)) {
    throw new Error('The site repository already exists. Run the plan again.');
  }
  const repo = await api(`/orgs/${owner}/repos`, {
    method: 'POST',
    body: { name, visibility: plan.visibility, auto_init: true },
  });
  if (repo?.full_name?.toLowerCase() !== repository || repo.private !== false ||
    !Number.isSafeInteger(repo.id) || repo.id <= 0) {
    throw new Error('GitHub did not confirm creation of the intended public repository. Check the repository before retrying.');
  }
  if (repo.default_branch !== 'main') {
    throw new Error('The repository was created. Set its default branch to main before continuing.');
  }
  return { repository, visibility: plan.visibility, branch: repo.default_branch };
}

function encryptSecret(value, publicKey) {
  const key = sodium.from_base64(publicKey.key, sodium.base64_variants.ORIGINAL);
  return {
    key_id: publicKey.key_id,
    encrypted_value: sodium.to_base64(sodium.crypto_box_seal(value, key), sodium.base64_variants.ORIGINAL),
  };
}

async function saveSecret(api, path, name, encrypted) {
  const endpoint = `${path}/secrets/${name}`;
  try {
    await api(endpoint, { method: 'PUT', body: encrypted });
  } catch (error) {
    if ((await getIfPresent(api, endpoint))?.name !== name) throw error;
  }
}

async function deploymentPolicies(api, accountId, zoneId) {
  const { result: groups } = await api(`/accounts/${accountId}/tokens/permission_groups`);
  return [[accountScope, accountId, workerPermissions], [zoneScope, zoneId, zonePermissions]]
    .map(([scope, resource, permissions]) => ({
      effect: 'allow',
      resources: { [`${scope}.${resource}`]: '*' },
      permission_groups: permissions.map((name) => {
        const group = groups?.find((item) => item.name === name && item.scopes?.includes(scope) && item.is_selectable !== false);
        if (!/^[a-f0-9]{32}$/.test(group?.id ?? '')) throw new Error(`Cloudflare does not offer ${name} in this scope.`);
        return { id: group.id };
      }),
    }));
}

async function assertTokenNameAvailable(api, endpoint, name) {
  for (let page = 1; ; page++) {
    const { result, result_info: info } = await api(`${endpoint}?page=${page}&per_page=50`);
    if (!Array.isArray(result) || !Number.isSafeInteger(info?.total_count) ||
      !Number.isSafeInteger(info.per_page) || info.per_page < 1 || info.page !== page) {
      throw new Error('Cloudflare did not return a verifiable token list.');
    }
    if (result.some((token) => token.name === name && token.status !== 'disabled' && token.status !== 'expired')) {
      throw new Error(`Cloudflare already has an active ${name} token. Review that token before issuing another.`);
    }
    if (page * info.per_page >= info.total_count) return;
    if (!result.length) throw new Error('Cloudflare returned an incomplete token list.');
  }
}

async function deploymentSecret(plan, publicKey, api, checkpoint) {
  try {
    const saved = JSON.parse(await readFile(checkpoint, 'utf8'));
    if (saved.zoneId !== plan.zoneId || saved.key_id !== publicKey.key_id ||
      typeof saved.encrypted_value !== 'string') {
      throw new Error('The sealed deployment credential no longer matches this zone or GitHub environment key.');
    }
    return { key_id: saved.key_id, encrypted_value: saved.encrypted_value };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const endpoint = `/accounts/${plan.accountId}/tokens`;
  const name = `WebFactory deploy ${plan.production.repositoryId}`;
  const policies = await deploymentPolicies(api, plan.accountId, plan.zoneId);
  await assertTokenNameAvailable(api, endpoint, name);
  const { result } = await api(endpoint, { method: 'POST', body: { name, policies } });
  if (result?.name !== name || typeof result.value !== 'string' || !result.value) {
    throw new Error(`Cloudflare did not return the new ${name} token value. Check its account token list.`);
  }
  const encrypted = encryptSecret(result.value, publicKey);
  await writeFile(checkpoint, JSON.stringify({ zoneId: plan.zoneId, ...encrypted }), { flag: 'wx', mode: 0o600 });
  return encrypted;
}

export async function applyProduction(plan, api = github, cloudflare = tokenApi, directory = '.webfactory/production') {
  const { repository } = plan.site;
  const path = productionPath(repository);
  const checkpoint = join(directory, `${plan.accountId}-${plan.production.repositoryId}.json`);
  const lock = `${checkpoint}.lock`;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(lock, { mode: 0o700 });
  try {
    const { branchStep } = plan.production;
    if (branchStep === 'create' || branchStep === 'select') {
      await api(path, {
        method: 'PUT', body: { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } },
      });
    }
    if (branchStep !== 'ready') {
      await api(`${path}/deployment-branch-policies`, { method: 'POST', body: { name: 'main', type: 'branch' } });
    }
    const state = await readProduction(repository, api);
    if (state.repositoryId !== plan.production.repositoryId || state.branchStep !== 'ready' ||
      (plan.production.environmentId !== null && state.environmentId !== plan.production.environmentId)) {
      throw new Error('GitHub production must allow only the main branch before adding deployment credentials.');
    }
    const added = state.missingSecrets.filter((name) => plan.production.missingSecrets.includes(name));
    if (added.length) {
      const publicKey = await api(`${path}/secrets/public-key`);
      await sodium.ready;
      if (!publicKey?.key_id || sodium.from_base64(publicKey.key, sodium.base64_variants.ORIGINAL).length !==
        sodium.crypto_box_PUBLICKEYBYTES) throw new Error('GitHub did not provide a usable environment public key.');
      if (added.includes(accountSecret)) {
        await saveSecret(api, path, accountSecret, encryptSecret(plan.accountId, publicKey));
      }
      if (added.includes(deploySecret)) {
        const encrypted = await deploymentSecret(plan, publicKey, cloudflare, checkpoint);
        await saveSecret(api, path, deploySecret, encrypted);
      }
    }
    const remaining = await missingSecrets(api, path);
    if (remaining.length) throw new Error('GitHub production setup is incomplete. Run the site plan again.');
    await rm(checkpoint, { force: true });
    return { repository, environment: 'production', branch: 'main', addedSecrets: added };
  } finally {
    await rmdir(lock);
  }
}

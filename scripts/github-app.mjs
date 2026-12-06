import { createPrivateKey, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { getJson } from './domain-inventory.mjs';

const requiredPermissions = ['administration', 'contents', 'environments', 'workflows'];
const defaultConfig = '.webfactory/github-app.json';

function requestGitHub(path, token, options) {
  return getJson('GitHub', new URL(`https://api.github.com${path}`), `Bearer ${token}`, {
    ...options,
    headers: { 'x-github-api-version': '2026-03-10' },
  });
}

async function readSigningKey(path) {
  let pem;
  try {
    pem = await readFile(path);
    return createPrivateKey(pem);
  } catch {
    throw new Error('Could not load the GitHub App signing key from the configured private key file.');
  } finally {
    pem?.fill(0);
  }
}

export function createAppClient(config, request = requestGitHub, loadKey = readSigningKey) {
  const { organization, appId, installationId, privateKeyPath } = config ?? {};
  if (typeof organization !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(organization) ||
    !Number.isSafeInteger(appId) || appId <= 0 || !Number.isSafeInteger(installationId) || installationId <= 0 ||
    typeof privateKeyPath !== 'string' || !isAbsolute(privateKeyPath)) {
    throw new Error('Set organization, numeric appId and installationId, and an absolute privateKeyPath for GitHub App authentication.');
  }
  const owner = organization.toLowerCase();
  const installPath = `/app/installations/${installationId}`;
  let installation;
  let credentials;
  let refresh;

  async function signJwt() {
    const key = await loadKey(privateKeyPath);
    if (key.asymmetricKeyType !== 'rsa') throw new Error('The GitHub App private key must be RSA.');
    const base64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const message = `${base64({ alg: 'RS256', typ: 'JWT' })}.${base64({ iat: now - 60, exp: now + 480, iss: String(appId) })}`;
    return `${message}.${sign('RSA-SHA256', Buffer.from(message), key).toString('base64url')}`;
  }

  async function getInstallation() {
    if (!installation) {
      const result = await request(installPath, await signJwt());
      if (result?.id !== installationId || result.app_id !== appId || result.target_type !== 'Organization' ||
        result.account?.login?.toLowerCase() !== owner || result.suspended_at) {
        throw new Error('GitHub App installation did not match the configured organization and app.');
      }
      if (!requiredPermissions.every((permission) => result.permissions?.[permission] === 'write')) {
        throw new Error('GitHub App needs write permissions for Administration, Contents, Environments and Workflows.');
      }
      installation = {
        owner, appId, installationId, repositorySelection: result.repository_selection,
        permissions: Object.fromEntries(requiredPermissions.map((permission) => [permission, 'write'])),
      };
    }
    return installation;
  }

  async function getToken() {
    if (credentials && credentials.expiresAt > Date.now() + 60_000) return credentials.token;
    refresh ??= (async () => {
      await getInstallation();
      const response = await request(`${installPath}/access_tokens`, await signJwt(), { method: 'POST' });
      const expiresAt = Date.parse(response?.expires_at);
      if (typeof response?.token !== 'string' || !response.token || !(expiresAt > Date.now() + 60_000)) {
        throw new Error('GitHub did not issue a usable installation access token.');
      }
      credentials = { token: response.token, expiresAt };
      return credentials.token;
    })();
    try {
      return await refresh;
    } finally {
      refresh = undefined;
    }
  }

  async function call(path, options) {
    const repoOwner = /^\/(?:repos|orgs)\/([^/?]+)/.exec(path)?.[1];
    if (repoOwner !== owner && path !== '/installation/repositories?per_page=1') {
      throw new Error(`The GitHub App can only act on the configured organization ${owner}.`);
    }
    return request(path, await getToken(), options);
  }
  return { call, getInstallation };
}

let configuredApp;

async function loadApp() {
  const path = resolve(process.env.WEBFACTORY_GITHUB_APP_CONFIG ?? defaultConfig);
  let config;
  try {
    config = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error('Configure .webfactory/github-app.json or set WEBFACTORY_GITHUB_TOKEN for an existing repository.');
    }
    throw error;
  }
  return createAppClient(config);
}

function getApp() {
  configuredApp ??= loadApp();
  return configuredApp;
}

export async function github(path, options) {
  const token = process.env.WEBFACTORY_GITHUB_TOKEN;
  if (token) return requestGitHub(path, token, options);
  return (await getApp()).call(path, options);
}

export async function repositoryInstallation() {
  if (process.env.WEBFACTORY_GITHUB_TOKEN) return null;
  return (await getApp()).getInstallation();
}

async function verifyInstallation() {
  const app = await getApp();
  const installation = await app.getInstallation();
  const { total_count: repositoryCount } = await app.call('/installation/repositories?per_page=1');
  if (!Number.isSafeInteger(repositoryCount) || repositoryCount < 0) {
    throw new Error('GitHub did not confirm the repositories for this installation.');
  }
  console.log(JSON.stringify({ ...installation, repositoryCount }, null, 2));
}

if (import.meta.main) {
  verifyInstallation().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sodium from 'libsodium-wrappers';
import { applyProduction, createRepository, readProduction, verifyCloudflareAccount } from '../scripts/site-production.mjs';

const repository = 'example/shop';
const accountId = 'a'.repeat(32);
const zoneId = 'b'.repeat(32);
const accountScope = 'com.cloudflare.api.account';
const zoneScope = `${accountScope}.zone`;
const token = 'a-test-fixture-for-the-deployment-secret';
const missing = () => Object.assign(new Error('missing'), { status: 404 });
const permissionGroups = [
  { id: '1'.repeat(32), name: 'Workers Scripts Write', scopes: [accountScope] },
  { id: '2'.repeat(32), name: 'Zone Read', scopes: [zoneScope] },
  { id: '3'.repeat(32), name: 'Workers Routes Write', scopes: [zoneScope] },
];

function fixture(key, { existingRules, failOnce = false } = {}) {
  const rules = existingRules ?? [];
  const secrets = new Map();
  const writes = [];
  let policy = existingRules ? { custom_branch_policies: true, protected_branches: false } : undefined;
  const path = `/repos/${repository}/environments/production`;
  const cloudflare = async (url, options) => {
    if (url.endsWith('/permission_groups')) return { result: permissionGroups };
    if (!options) return { result: [], result_info: { page: 1, per_page: 50, total_count: 0 } };
    assert.equal(secrets.get('CLOUDFLARE_ACCOUNT_ID'), accountId);
    writes.push(['token', options.body]);
    return { result: { name: options.body.name, value: token } };
  };
  const github = async (url, options) => {
    if (url === `/repos/${repository}`) return { id: 123, full_name: repository, default_branch: 'main' };
    if (url === path) {
      if (options?.method === 'PUT') {
        writes.push(['environment']);
        policy = options.body.deployment_branch_policy;
        return null;
      }
      if (!policy) throw missing();
      return { id: 42, name: 'production', deployment_branch_policy: policy, protection_rules: [] };
    }
    if (url.startsWith(`${path}/deployment-branch-policies`)) {
      if (options?.method === 'POST') {
        writes.push(['rule']);
        rules.push(options.body);
      }
      return { branch_policies: rules, total_count: rules.length };
    }
    if (url === `${path}/secrets/public-key`) {
      return { key_id: 'test-key', key: sodium.to_base64(key.publicKey, sodium.base64_variants.ORIGINAL) };
    }
    const name = url.split('/').at(-1);
    if (!options) {
      if (secrets.has(name)) return { name };
      throw missing();
    }
    assert.deepEqual(rules, [{ name: 'main', type: 'branch' }]);
    assert.equal(options.body.key_id, 'test-key');
    assert.ok(!JSON.stringify(options.body).includes(token));
    if (name === 'CLOUDFLARE_API_TOKEN' && failOnce) {
      failOnce = false;
      throw new Error('GitHub connection failed');
    }
    const sealed = sodium.from_base64(options.body.encrypted_value, sodium.base64_variants.ORIGINAL);
    secrets.set(name, sodium.crypto_box_seal_open(sealed, key.publicKey, key.privateKey, 'text'));
    writes.push(['secret', name]);
    return null;
  };
  return { github, cloudflare, writes, secrets };
}

async function plan(github) {
  return { site: { repository }, accountId, zoneId, production: await readProduction(repository, github) };
}

test('creates main-only production, seals credentials to its key and leaves existing secrets alone', async (t) => {
  await sodium.ready;
  const directory = await mkdtemp(join(tmpdir(), 'webfactory-production-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const { github, cloudflare, writes, secrets } = fixture(sodium.crypto_box_keypair());
  const result = await applyProduction(await plan(github), github, cloudflare, directory);
  assert.deepEqual(result.addedSecrets, ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN']);
  assert.equal(secrets.get('CLOUDFLARE_API_TOKEN'), token);
  assert.deepEqual(writes.map(([step]) => step), ['environment', 'rule', 'secret', 'token', 'secret']);
  const request = writes.find(([step]) => step === 'token')[1];
  assert.deepEqual(request.policies, [
    { effect: 'allow', resources: { [`${accountScope}.${accountId}`]: '*' }, permission_groups: [{ id: permissionGroups[0].id }] },
    { effect: 'allow', resources: { [`${zoneScope}.${zoneId}`]: '*' }, permission_groups: [{ id: permissionGroups[1].id }, { id: permissionGroups[2].id }] },
  ]);
  const next = await plan(github);
  assert.deepEqual(next.production.missingSecrets, []);
  assert.deepEqual((await applyProduction(next, github, cloudflare, directory)).addedSecrets, []);
  assert.equal(writes.length, 5);
});

test('resumes sealed delivery after a GitHub write error without minting a duplicate', async (t) => {
  await sodium.ready;
  const directory = await mkdtemp(join(tmpdir(), 'webfactory-production-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const { github, cloudflare, writes, secrets } = fixture(sodium.crypto_box_keypair(), { failOnce: true });
  await assert.rejects(applyProduction(await plan(github), github, cloudflare, directory), /connection failed/);
  const checkpoint = join(directory, `${accountId}-123.json`);
  assert.ok(!(await readFile(checkpoint, 'utf8')).includes(token));
  await applyProduction(await plan(github), github, cloudflare, directory);
  assert.equal(writes.filter(([step]) => step === 'token').length, 1);
  assert.equal(secrets.get('CLOUDFLARE_API_TOKEN'), token);
  await assert.rejects(readFile(checkpoint), { code: 'ENOENT' });
});

test('leaves production rules for other branches or tags untouched', async () => {
  for (const existingRules of [[{ name: 'main', type: 'tag' }], [{ name: '*', type: 'branch' }]]) {
    const { github } = fixture(null, { existingRules });
    assert.equal((await plan(github)).production.branchStep, 'review');
  }
});

test('plans and creates only the approved public organization repository', async () => {
  const getInstallation = async () => ({ owner: 'example', installationId: 456 });
  const requests = [];
  const api = async (path, options) => {
    if (!options) throw missing();
    requests.push([path, options]);
    return { full_name: repository, default_branch: 'main', id: 123, private: false };
  };
  const production = await readProduction(repository, api, getInstallation);
  assert.deepEqual(production, { branchStep: 'create-repository', installationId: 456 });
  const approved = { site: { repository }, visibility: 'public', installationId: production.installationId };
  await assert.rejects(createRepository({ ...approved, installationId: 789 }, api, getInstallation), /approved repository plan/);
  assert.deepEqual(requests, []);
  assert.deepEqual(await createRepository(approved, api, getInstallation), { repository, visibility: 'public', branch: 'main' });
  assert.deepEqual(requests, [
    ['/orgs/example/repos', { method: 'POST', body: { name: 'shop', visibility: 'public', auto_init: true } }],
  ]);
});

test('verifies Cloudflare access and reports an unconfigured workers.dev subdomain', async () => {
  const dns = async (path) => {
    if (path.endsWith('/subdomain')) throw missing();
    if (path.endsWith('/verify')) return { result: { status: 'active' } };
    return { result: [] };
  };
  const provisioning = async (path) => path.endsWith('/verify') ? { result: { status: 'active' } } : {
    result: permissionGroups.map((group) => ({ ...group, is_selectable: true })),
  };
  assert.deepEqual(await verifyCloudflareAccount(accountId, dns, provisioning), {
    accountId, dnsToken: 'active', provisioningToken: 'active', workersSubdomain: null,
  });
});

import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAppClient } from '../scripts/github-app.mjs';

const config = { organization: 'site-org', appId: 123, installationId: 456, privateKeyPath: join(tmpdir(), 'test.pem') };
const permissions = { administration: 'write', contents: 'write', environments: 'write', workflows: 'write' };
const installation = {
  id: 456, app_id: 123, target_type: 'Organization', account: { login: 'site-org' },
  repository_selection: 'all', permissions,
};
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

test('signs locally, validates the organization and shares a short-lived token across concurrent requests', async () => {
  const calls = [];
  const app = createAppClient(config, async (path, token, options) => {
    calls.push(path);
    if (path.startsWith('/app/')) {
      const [header, payload, signature] = token.split('.');
      assert.equal(JSON.parse(Buffer.from(header, 'base64url')).alg, 'RS256');
      assert.equal(JSON.parse(Buffer.from(payload, 'base64url')).iss, '123');
      assert.ok(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url')));
      if (options?.method === 'POST') {
        return { token: 'fixture-installation-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() };
      }
      return installation;
    }
    assert.equal(token, 'fixture-installation-token');
    return { path };
  }, async () => privateKey);

  await assert.rejects(app.call('/repos/another-owner/shop'), /configured organization/);
  assert.deepEqual(calls, []);
  const repos = await Promise.all([app.call('/repos/site-org/one'), app.call('/repos/site-org/two')]);
  assert.deepEqual(repos.map(({ path }) => path), ['/repos/site-org/one', '/repos/site-org/two']);
  assert.equal(calls.filter((path) => path.endsWith('/access_tokens')).length, 1);
});

test('rejects an installation associated with another organization before requesting a token', async () => {
  const calls = [];
  const app = createAppClient(config, async (path) => {
    calls.push(path);
    return { ...installation, account: { login: 'another-owner' } };
  }, async () => privateKey);
  await assert.rejects(app.call('/repos/site-org/shop'), /did not match/);
  assert.deepEqual(calls, ['/app/installations/456']);
});

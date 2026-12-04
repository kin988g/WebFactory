import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { verifyRelease } from '../scripts/verify-release.mjs';

const commit = 'a'.repeat(40);

async function serveSite(t, { homeStatus = 200, versionType = 'application/json', publishedCommit = commit } = {}) {
  const server = createServer((request, response) => {
    if (request.url === '/') {
      response.writeHead(homeStatus, { 'content-type': 'text/html' });
      response.end('<h1>WebFactory</h1>');
      return;
    }

    response.writeHead(200, { 'content-type': versionType });
    response.end(JSON.stringify({ commit: publishedCommit }));
  });

  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  return new URL(`http://127.0.0.1:${server.address().port}`);
}

test('accepts the expected published commit and a healthy homepage', async (t) => {
  await verifyRelease(await serveSite(t), commit);
});

test('rejects a broken homepage even when the commit is correct', async (t) => {
  await assert.rejects(verifyRelease(await serveSite(t, { homeStatus: 503 }), commit), /HTTP 503/);
});

test('rejects an older published commit', async (t) => {
  const url = await serveSite(t, { publishedCommit: 'b'.repeat(40) });
  await assert.rejects(verifyRelease(url, commit), /Expected release/);
});

test('rejects HTML returned by a fallback for the version URL', async (t) => {
  const url = await serveSite(t, { versionType: 'text/html' });
  await assert.rejects(verifyRelease(url, commit), /Expected a JSON version response/);
});

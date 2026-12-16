// Exercise the actual target-architecture listener in the isolated image build.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const key = 'a'.repeat(64);
const page = '<title>Orbis is suspended</title>';
const policy = "default-src 'none'";
const child = spawn('/usr/local/bin/orbis-wake', [], {
  env: { ORBIS_KEY: key, ORBIS_PAGE: page, ORBIS_POLICY: policy },
  stdio: 'inherit',
  timeout: 15000,
});
const exited = once(child, 'exit');
const request = (path, options) => fetch(`http://127.0.0.1:3000${path}`, { ...options, signal: AbortSignal.timeout(3000) });
const wake = (headers) => request('/_orbis/wake', { method: 'POST', headers });
try {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await request('/recovery/');
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-security-policy'), policy);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(await response.text(), page);
      break;
    } catch (error) {
      if (error.cause?.code !== 'ECONNREFUSED' || attempt >= 50 || child.exitCode !== null) throw error;
      await delay(50);
    }
  }
  const health = await request('/api/health', { method: 'HEAD' });
  assert.equal(health.status, 503);
  assert.equal(health.headers.get('x-orbis-suspended'), '1');
  assert.equal((await wake({})).status, 403);
  assert.equal((await wake({ 'X-Orbis-Wake': key, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await wake({ 'X-Orbis-Wake': key })).status, 202);
  assert.deepEqual(await exited, [0, null]);
} finally {
  if (child.exitCode === null) child.kill('SIGKILL');
}

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const express = require('express');
const { limit } = require('../src/middleware/security');

const nginx = process.env.NGINX_TEST_BINARY;

async function freeLocalPort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function startNginx(proxy, upstreamPort, t) {
  const directory = await mkdtemp(join(tmpdir(), 'tameer-proxy-'));
  const port = await freeLocalPort();
  const template = await readFile(join(__dirname, '../../frontend/nginx.conf'), 'utf8');
  const site = template
    .replace('${TRUSTED_TLS_PROXY_CIDR}', proxy)
    .replace('listen 8080;', `listen 127.0.0.1:${port};`)
    .replace('http://backend:5001', `http://127.0.0.1:${upstreamPort}`);
  await writeFile(join(directory, 'nginx.conf'), [
    'pid nginx.pid;',
    'error_log stderr;',
    'events {}',
    'http { access_log off; client_body_temp_path client_temp; proxy_temp_path proxy_temp;',
    site,
    '}'
  ].join('\n'));
  const nginxProcess = spawn(nginx, ['-p', directory + '/', '-c', 'nginx.conf', '-g', 'daemon off;']);
  const logs = [];
  nginxProcess.stderr.on('data', data => logs.push(data));
  nginxProcess.on('error', error => logs.push(error.message));
  t.after(async () => {
    if (nginxProcess.pid && nginxProcess.exitCode === null && nginxProcess.signalCode === null) {
      nginxProcess.kill();
      await once(nginxProcess, 'exit');
    }
    await rm(directory, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 20; attempt++) {
    if (nginxProcess.exitCode !== null) break;
    try {
      if ((await fetch(base + '/healthz', { signal: AbortSignal.timeout(500) })).ok) return base;
    } catch {}
    await delay(100);
  }
  throw new Error('nginx did not start: ' + logs.join(''));
}

test('nginx keeps per-client quotas independent only for a configured TLS ingress', { skip: !nginx }, async t => {
  const previous = process.env.TRUST_PROXY;
  process.env.TRUST_PROXY = '127.0.0.1';
  const application = require('../src/app');
  if (previous === undefined) delete process.env.TRUST_PROXY;
  else process.env.TRUST_PROXY = previous;
  const trustedHop = application.get('trust proxy fn');
  assert.equal(trustedHop('127.0.0.1'), true);
  assert.equal(trustedHop('192.0.2.22'), false);

  const upstream = express();
  upstream.set('trust proxy', trustedHop);
  upstream.use('/api/client', limit(1));
  upstream.get('/api/client', (req, res) => res.json({ address: req.ip }));
  const listener = upstream.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise(resolve => listener.close(resolve)));
  const upstreamPort = listener.address().port;

  const direct = await startNginx('unix:', upstreamPort, t);
  const throughTlsProxy = await startNginx('127.0.0.1', upstreamPort, t);
  const request = (base, address) => fetch(base + '/api/client', {
    headers: { 'X-Forwarded-For': address }
  });

  const local = await request(direct, '192.0.2.10');
  assert.deepEqual(await local.json(), { address: '127.0.0.1' });
  assert.equal((await request(direct, '192.0.2.11')).status, 429);

  const first = await request(throughTlsProxy, '192.0.2.10');
  const second = await request(throughTlsProxy, '192.0.2.11');
  assert.deepEqual(await first.json(), { address: '192.0.2.10' });
  assert.deepEqual(await second.json(), { address: '192.0.2.11' });
  assert.equal((await request(throughTlsProxy, '192.0.2.10')).status, 429);
});

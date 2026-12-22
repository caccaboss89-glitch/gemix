// test/internal-notify-server.test.js
//
// The internal HTTP server of the bot, on a free port of this machine: what it
// takes from the sandbox proxy, what it tells of WhatsApp, whom it refuses, and
// where it listens. The alerts it forwards stop at a fake notifier.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import env from '../src/config/env.js';
import { AdminNotifier } from '../src/utils/adminNotifier.js';

const SERVER_URL = new URL('../src/utils/internalNotifyServer.js', import.meta.url).href;
const ENV_URL = new URL('../src/config/env.js', import.meta.url).href;
const ROLE_URL = new URL('../src/config/processRole.js', import.meta.url).href;
const SECRET = 'internal-secret';

env.GEMIX_NOTIFY_BIND = '127.0.0.1';

/** The module as a deployment with this secret loads it: it reads the secret once. */
function load(secret) {
  env.GEMIX_NOTIFY_SECRET = secret;
  return import(`${SERVER_URL}?secret=${secret}`);
}
const open = await load('');
const guarded = await load(SECRET);

/** Starts the server on a free port; returns how to call it and what it forwards to the admin. */
async function serve(t, { startInternalNotifyServer, stopInternalNotifyServer }, options) {
  for (const method of ['log', 'warn']) t.mock.method(console, method, () => {});
  const forwarded = [];
  t.mock.method(AdminNotifier.prototype, 'notify', async (...alert) => {
    forwarded.push(alert);
    return { sent: true };
  });
  const server = startInternalNotifyServer({ port: 0, ...options });
  t.after(stopInternalNotifyServer);
  await once(server, 'listening');
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  const call = async (method, route, { body, headers } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, { method, body, headers });
    return { status: response.status, text: await response.text() };
  };
  return { call, forwarded };
}

test('a notification of the sandbox proxy is forwarded to the admin, cut to size', async (t) => {
  const { call, forwarded } = await serve(t, open);
  const body = JSON.stringify({ source: 's'.repeat(150), details: 'd'.repeat(600) });
  assert.deepEqual(await call('POST', '/notify', { body }), { status: 200, text: 'ok' });
  assert.deepEqual(forwarded, [['s'.repeat(100), 'd'.repeat(500)]]);
});

test('a notification without a source or details is taken and not forwarded', async (t) => {
  const { call, forwarded } = await serve(t, open);
  for (const body of ['{"source":"proxy"}', '{"details":"quota"}', '{}']) {
    assert.deepEqual(await call('POST', '/notify', { body }), { status: 200, text: 'ok' }, body);
  }
  assert.deepEqual(forwarded, []);
});

test('a notification that is not JSON or is too long is refused', async (t) => {
  const { call, forwarded } = await serve(t, open);
  assert.deepEqual(await call('POST', '/notify', { body: 'quota' }), { status: 400, text: '' });
  // The cap is in bytes: these are fewer than 4096 characters.
  const body = JSON.stringify({ source: 'proxy', details: 'à'.repeat(2_100) });
  await assert.rejects(call('POST', '/notify', { body }));
  assert.deepEqual(forwarded, []);
});

test('with a secret, a notification needs it', async (t) => {
  const { call, forwarded } = await serve(t, guarded);
  const body = JSON.stringify({ source: 'proxy', details: 'quota' });
  for (const headers of [{}, { 'x-notify-secret': 'wrong' }, { 'x-notify-secret': '' }]) {
    assert.deepEqual(await call('POST', '/notify', { body, headers }), { status: 403, text: 'forbidden' });
  }
  assert.deepEqual(forwarded, []);
  const headers = { 'x-notify-secret': SECRET };
  assert.deepEqual(await call('POST', '/notify', { body, headers }), { status: 200, text: 'ok' });
  assert.deepEqual(forwarded, [['proxy', 'quota']]);
});

test('GET /health tells the state WhatsApp is in at that moment', async (t) => {
  let status;
  const { call, forwarded } = await serve(t, open, { whatsAppStatus: () => status });
  for (status of ['connecting', 'linking', 'ready', 'connecting']) {
    assert.deepEqual(await call('GET', '/health'), { status: 200, text: `{"whatsapp":"${status}"}` });
  }
  assert.deepEqual(forwarded, []);
});

test('with a secret, GET /health needs it', async (t) => {
  const { call } = await serve(t, guarded, { whatsAppStatus: () => 'ready' });
  for (const headers of [{}, { 'x-notify-secret': 'wrong' }, { 'x-notify-secret': '' }]) {
    assert.deepEqual(await call('GET', '/health', { headers }), { status: 403, text: 'forbidden' });
  }
  const headers = { 'x-notify-secret': SECRET };
  assert.deepEqual(await call('GET', '/health', { headers }), { status: 200, text: '{"whatsapp":"ready"}' });
});

test('any other request is not found, with or without a secret', async (t) => {
  for (const server of [open, guarded]) {
    const { call } = await serve(t, server);
    for (const [method, route] of [['GET', '/'], ['GET', '/notify'], ['PUT', '/notify'], ['POST', '/'],
      ['POST', '/notify/'], ['POST', '/health'], ['HEAD', '/health'], ['GET', '/health/']]) {
      assert.deepEqual(await call(method, route), { status: 404, text: '' }, `${method} ${route}`);
    }
  }
});

test('it listens on the configured address and port, once', (t) => {
  t.after(() => open.stopInternalNotifyServer().catch(() => {}));
  const listen = t.mock.method(net.Server.prototype, 'listen', () => {});
  const server = open.startInternalNotifyServer({});
  assert.equal(open.startInternalNotifyServer({}), server);
  assert.deepEqual(listen.mock.calls.map(call => call.arguments.slice(0, 2)), [[env.INTERNAL_SERVER_PORT, '127.0.0.1']]);
});

test('its port is the one written in GEMIX_NOTIFY_URL, or 9999', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemix-internal-server-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cases = [
    ['http://172.17.0.1:9998/notify', 9998],
    ['http://172.17.0.1/notify', 9999],
    // The port an address leaves out because its protocol implies it.
    ['http://172.17.0.1:80/notify', 9999],
    ['', 9999],
    ['172.17.0.1', 9999],
    ['http://172.17.0.1:99999/notify', 9999]
  ];
  // In an empty folder there is no .env, and the role is one that starts without the address.
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    (await import('${ROLE_URL}')).declareProcessRole('pcAgent');
    const read = async (url, i) => {
      process.env.GEMIX_NOTIFY_URL = url;
      return (await import('${ENV_URL}?' + i)).default.INTERNAL_SERVER_PORT;
    };
    const ports = [];
    for (const [i, url] of ${JSON.stringify(cases.map(([url]) => url))}.entries()) ports.push(await read(url, i));
    delete process.env.GEMIX_NOTIFY_URL;
    ports.push((await import('${ENV_URL}?unset')).default.INTERNAL_SERVER_PORT);
    console.log(JSON.stringify(ports));
  `], {
    cwd: dir,
    env: { MINECRAFT_AGENT_TOKEN: 'test-token', MINECRAFT_SERVER_SCRIPT: 'start.bat' },
    encoding: 'utf8',
    timeout: 30_000
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [...cases.map(([, port]) => port), 9999]);
});

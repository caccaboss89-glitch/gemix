// test/whatsapp-watch.test.js
//
// The emergency remote's watch on GemiX's WhatsApp: when it writes to the owner
// and what, how it asks GemiX, what it remembers, and how the remote runs it.
// The clock, Discord and GemiX are fakes; HTTP stays on this machine.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { format } from 'node:util';
import { Routes } from 'discord-api-types/v10';
import constants from '../src/config/constants.js';
import envConfig from '../src/config/env.js';
import {
  BACK_AFTER_MS,
  BACK_TEXT,
  DOWN_AFTER_MS,
  DOWN_TEXTS,
  POLL_MS,
  PROBE_TIMEOUT_MS,
  RETRY_AFTER_MS,
  createHealthProbe,
  createOwnerNotifier,
  createWatchStore,
  createWhatsAppWatch,
  healthUrl
} from '../src/remote/whatsappWatch.js';

const OWNER = '100000000000000001';
const CHANNEL = '300000000000000003';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemix-whatsapp-watch-'));
after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

// The remote takes the path of its state file from here when it loads.
constants.DATA_DIR = path.join(tempDir, 'data');
const { createDiscordRemote } = await import('../src/remote/discordRemote.js');

/** Discord as it refuses a private message. */
function refusal() {
  return Object.assign(new Error('Cannot send messages to this user'), { code: 50007, url: 'https://example.invalid/secret' });
}

/** A watch on a clock that moves only with `keep`, and what it did. */
function rig({ saved = { alerted: false }, probe, notify, load = async () => saved, save } = {}) {
  const state = { time: 0, status: 'ready', attempts: [], sent: [], saves: [], logs: [] };
  const log = Object.fromEntries(['info', 'warn'].map(level => [level, (...args) => state.logs.push(format(...args))]));
  const watch = createWhatsAppWatch({
    probe: probe ?? (async () => state.status),
    notify: async (text) => {
      state.attempts.push({ at: state.time, text });
      await notify?.();
      state.sent.push(text);
    },
    store: {
      load,
      save: async (value) => {
        state.saves.push(structuredClone(value));
        await save?.();
      }
    },
    now: () => state.time,
    log
  });
  state.tick = watch.tick;
  /** One check at once and then one every POLL_MS, for `ms`, all reading this status. */
  state.keep = async (status, ms = 0) => {
    state.status = status;
    await watch.tick();
    for (let passed = POLL_MS; passed <= ms; passed += POLL_MS) {
      state.time += POLL_MS;
      await watch.tick();
    }
  };
  return state;
}

test('the times of the watch are the agreed ones', () => {
  assert.deepEqual(
    [POLL_MS, PROBE_TIMEOUT_MS, DOWN_AFTER_MS, BACK_AFTER_MS, RETRY_AFTER_MS],
    [30_000, 5_000, 300_000, 120_000, 600_000]
  );
});

test('a GemiX that is always ready, or away for as long as a restart takes, raises no alert', async () => {
  const watched = rig();
  await watched.keep('ready', 3_600_000);
  for (const status of ['unreachable', 'connecting', 'linking']) {
    await watched.keep(status, DOWN_AFTER_MS - POLL_MS);
    await watched.keep('ready', 3_600_000);
  }
  // Interrupted, the minutes do not add up.
  for (let i = 0; i < 5; i += 1) {
    await watched.keep('unreachable', DOWN_AFTER_MS - POLL_MS);
    await watched.keep('ready');
  }
  assert.deepEqual(watched.attempts, []);
  assert.deepEqual(watched.saves, []);
});

test('a GemiX that stays off WhatsApp raises one alert, as soon as the time is up', async () => {
  const texts = {
    unreachable: 'Avviso: da almeno cinque minuti GemiX non risponde ai controlli del telecomando. Può essere fermo, bloccato o in riavvio continuo, e con ogni probabilità non risponde nemmeno su WhatsApp. I comandi del telecomando funzionano lo stesso.',
    linking: 'Avviso: da almeno cinque minuti GemiX non è collegato a WhatsApp. Aspetta di essere ricollegato dal telefono: il QR o il codice sono nel log di GemiX. I comandi del telecomando funzionano lo stesso.',
    connecting: 'Avviso: da almeno cinque minuti GemiX non è collegato a WhatsApp. Il programma è acceso ma non riesce a collegarsi. I comandi del telecomando funzionano lo stesso.'
  };
  for (const [status, text] of Object.entries(texts)) {
    for (const before of [0, POLL_MS]) {
      const watched = rig();
      if (before) await watched.keep('ready', before);
      await watched.keep(status, DOWN_AFTER_MS + 24 * 3_600_000);
      assert.deepEqual(watched.attempts, [{ at: before + DOWN_AFTER_MS, text }], status);
      assert.deepEqual(watched.saves, [{ alerted: true }]);
    }
  }
});

test('going from one trouble to another does not start the time again, and the alert tells the last', async () => {
  for (const last of ['unreachable', 'linking', 'connecting']) {
    const watched = rig();
    for (const status of ['connecting', 'unreachable', 'linking']) {
      await watched.keep(status);
      watched.time += 90_000;
    }
    watched.time = DOWN_AFTER_MS;
    await watched.keep(last);
    assert.deepEqual(watched.attempts, [{ at: DOWN_AFTER_MS, text: DOWN_TEXTS[last] }]);
  }
});

test('after an alert the return is told once, when it has lasted, and a new fall raises a new alert', async () => {
  const watched = rig();
  await watched.keep('connecting', DOWN_AFTER_MS);
  await watched.keep('ready', BACK_AFTER_MS - POLL_MS);
  assert.deepEqual(watched.sent, [DOWN_TEXTS.connecting]);
  await watched.keep('ready', 3_600_000);
  assert.deepEqual(watched.sent, [DOWN_TEXTS.connecting, 'GemiX è di nuovo collegato a WhatsApp.']);
  assert.equal(watched.attempts[1].at, DOWN_AFTER_MS + BACK_AFTER_MS);
  assert.deepEqual(watched.saves, [{ alerted: true }, { alerted: false }]);
  await watched.keep('unreachable', DOWN_AFTER_MS);
  assert.deepEqual(watched.sent, [DOWN_TEXTS.connecting, BACK_TEXT, DOWN_TEXTS.unreachable]);
});

test('a return that does not last is not told, nor is the fall after it', async () => {
  const watched = rig();
  await watched.keep('connecting', DOWN_AFTER_MS);
  for (let i = 0; i < 5; i += 1) {
    await watched.keep('ready', BACK_AFTER_MS - POLL_MS);
    await watched.keep('connecting', 2 * DOWN_AFTER_MS);
  }
  assert.deepEqual(watched.sent, [DOWN_TEXTS.connecting]);
});

test('a remote restarted after its alert does not repeat it, and tells the return', async () => {
  const watched = rig({ saved: { alerted: true } });
  await watched.keep('unreachable', 3_600_000);
  assert.deepEqual(watched.sent, []);
  await watched.keep('ready', 3_600_000);
  assert.deepEqual(watched.sent, [BACK_TEXT]);
  assert.deepEqual(watched.saves, [{ alerted: false }]);
});

test('a state that is empty or cannot be read counts as no alert', async () => {
  for (const load of [async () => undefined, async () => ({}), async () => { throw new Error('unreadable'); }]) {
    const returned = rig({ load });
    await returned.keep('ready', 3_600_000);
    assert.deepEqual(returned.sent, []);
    assert.equal(returned.logs.some(line => line.includes('unreadable')), load.toString().includes('throw'));
    const fallen = rig({ load });
    await fallen.keep('linking', DOWN_AFTER_MS);
    assert.deepEqual(fallen.sent, [DOWN_TEXTS.linking]);
  }
});

test('a message Discord refuses is tried again after a while, for as long as it is due', async () => {
  let refused = true;
  const watched = rig({ notify: () => { if (refused) throw refusal(); } });
  await watched.keep('linking', DOWN_AFTER_MS + 2 * RETRY_AFTER_MS);
  assert.deepEqual(watched.attempts.map(({ at }) => at), [0, 1, 2].map(n => DOWN_AFTER_MS + n * RETRY_AFTER_MS));
  assert.deepEqual(watched.saves, []);
  const failures = watched.logs.filter(line => line.includes('Cannot send messages to this user'));
  assert.equal(failures.length, 3);
  assert.ok(failures.every(line => line.includes('50007') && !line.includes('secret')), failures.join('\n'));

  refused = false;
  await watched.keep('linking', RETRY_AFTER_MS);
  assert.deepEqual(watched.sent, [DOWN_TEXTS.linking]);

  refused = true;
  await watched.keep('ready', BACK_AFTER_MS + RETRY_AFTER_MS - POLL_MS);
  assert.equal(watched.attempts.filter(({ text }) => text === BACK_TEXT).length, 1);
  refused = false;
  await watched.keep('ready', RETRY_AFTER_MS);
  assert.deepEqual(watched.sent, [DOWN_TEXTS.linking, BACK_TEXT]);
});

test('a refused message that is no longer due is not sent', async () => {
  let refused = true;
  const watched = rig({ notify: () => { if (refused) throw refusal(); } });
  await watched.keep('linking', DOWN_AFTER_MS);
  refused = false;
  await watched.keep('ready', 2 * RETRY_AFTER_MS);
  assert.deepEqual(watched.sent, []);

  await watched.keep('linking', DOWN_AFTER_MS);
  refused = true;
  await watched.keep('ready', BACK_AFTER_MS);
  refused = false;
  await watched.keep('linking', 2 * RETRY_AFTER_MS);
  assert.deepEqual(watched.sent, [DOWN_TEXTS.linking]);
});

test('a check never rejects: a probe that fails is no answer, a state that is not saved is logged', async () => {
  const watched = rig({
    probe: async () => { throw new Error('probe broken'); },
    save: () => { throw new Error('disk full'); }
  });
  await watched.keep(null, 2 * DOWN_AFTER_MS);
  assert.deepEqual(watched.sent, [DOWN_TEXTS.unreachable]);
  assert.equal(watched.logs.filter(line => line.includes('disk full')).length, 1);
});

test('a check started during another does nothing', async () => {
  let answer;
  let probes = 0;
  const watched = rig({
    probe: () => {
      probes += 1;
      return new Promise((resolve) => { answer = resolve; });
    }
  });
  const first = watched.tick();
  await settle();
  await watched.tick();
  assert.equal(probes, 1);
  answer('ready');
  await first;
  const next = watched.tick();
  await settle();
  assert.equal(probes, 2);
  answer('ready');
  await next;
});

test('every change of status is logged once, the first included', async () => {
  const watched = rig();
  for (const status of ['ready', 'ready', 'connecting', 'linking', 'linking', 'ready']) await watched.keep(status, POLL_MS);
  assert.deepEqual(watched.logs, ['ready', 'connecting', 'linking', 'ready'].map(status => `WhatsApp status of GemiX: ${status}`));
});

/** An HTTP server on a free port of this machine, closed with the test. */
async function httpServer(t, answer) {
  const server = http.createServer(answer).listen(0, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, 'listening');
  return server.address().port;
}

test('the probe believes only a 200 with a known status', { timeout: 10_000 }, async (t) => {
  let reply;
  const seen = [];
  const port = await httpServer(t, (req, res) => {
    seen.push([req.method, req.url, req.headers['x-notify-secret']]);
    reply(res);
  });
  const url = `http://127.0.0.1:${port}/health`;
  const probe = createHealthProbe({ url, secret: '', timeoutMs: 5_000 });
  for (const status of ['ready', 'linking', 'connecting']) {
    reply = res => res.end(JSON.stringify({ whatsapp: status }));
    assert.equal(await probe(), status);
    for (const code of [201, 403, 404, 500]) {
      reply = res => res.writeHead(code).end(JSON.stringify({ whatsapp: status }));
      assert.equal(await probe(), 'unreachable', String(code));
    }
  }
  for (const body of ['', 'ok', 'null', '"ready"', '{}', '{"whatsapp":"unreachable"}', '{"whatsapp":["ready"]}']) {
    reply = res => res.end(body);
    assert.equal(await probe(), 'unreachable', body);
  }
  for (const request of seen) assert.deepEqual(request, ['GET', '/health', undefined]);

  seen.length = 0;
  reply = res => res.end('{"whatsapp":"ready"}');
  assert.equal(await createHealthProbe({ url, secret: 'internal-secret', timeoutMs: 5_000 })(), 'ready');
  assert.deepEqual(seen, [['GET', '/health', 'internal-secret']]);
});

test('the probe gives up on a GemiX that is stuck or gone', { timeout: 10_000 }, async (t) => {
  let reply = () => {};
  const port = await httpServer(t, (req, res) => reply(res));
  const probe = createHealthProbe({ url: `http://127.0.0.1:${port}/health`, secret: '', timeoutMs: 100 });
  assert.equal(await probe(), 'unreachable');
  reply = res => res.write('{"whatsapp":');
  assert.equal(await probe(), 'unreachable');

  const closed = http.createServer().listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const url = `http://127.0.0.1:${closed.address().port}/health`;
  closed.close();
  await once(closed, 'close');
  assert.equal(await createHealthProbe({ url, secret: '', timeoutMs: 5_000 })(), 'unreachable');
});

test('GemiX is asked where its internal server listens', () => {
  assert.equal(healthUrl('172.17.0.1', 9998), 'http://172.17.0.1:9998/health');
  assert.equal(healthUrl('0.0.0.0', 9998), 'http://127.0.0.1:9998/health');
  assert.equal(healthUrl('::', 9998), 'http://127.0.0.1:9998/health');
  assert.equal(healthUrl('::1', 9998), 'http://[::1]:9998/health');
});

test('a message to the owner opens the private channel and writes in it, or rejects', async () => {
  const nonces = [];
  for (const failing of [0, 1, 2]) {
    const calls = [];
    const rest = {
      post: async (route, options) => {
        calls.push([route, options]);
        if (calls.length === failing) throw refusal();
        return { id: CHANNEL };
      }
    };
    const sent = createOwnerNotifier({ rest, ownerId: OWNER })(BACK_TEXT);
    if (failing) await assert.rejects(sent, /Cannot send messages/);
    else await sent;
    const nonce = calls[1]?.[1].body.nonce;
    assert.deepEqual(calls, [
      [Routes.userChannels(), { body: { recipient_id: OWNER } }],
      [Routes.channelMessages(CHANNEL), { body: { content: BACK_TEXT, nonce, enforce_nonce: true } }]
    ].slice(0, failing || 2));
    if (calls[1]) nonces.push(nonce);
  }
  // Discord takes 25 characters at most, and drops a message whose nonce it has just seen.
  assert.equal(new Set(nonces).size, 2);
  for (const nonce of nonces) assert.match(nonce, /^[0-9a-f]{24}$/);
});

test('the state survives in its file, whose folder may not exist yet', async () => {
  const dir = path.join(tempDir, 'store', 'data');
  const file = path.join(dir, 'remoteWatch.json');
  const store = createWatchStore(file);
  assert.deepEqual(await store.load(), { alerted: false });
  for (const alerted of [true, false, true]) {
    await store.save({ alerted });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { alerted });
    assert.deepEqual(await createWatchStore(file).load(), { alerted });
  }
  assert.deepEqual(fs.readdirSync(dir), ['remoteWatch.json']);

  fs.writeFileSync(file, '{"alerted":');
  await assert.rejects(store.load());
  // A state that cannot take its place leaves nothing behind.
  fs.rmSync(file);
  fs.mkdirSync(path.join(file, 'in-the-way'), { recursive: true });
  await assert.rejects(store.save({ alerted: true }));
  assert.deepEqual(fs.readdirSync(dir), ['remoteWatch.json']);
});

/** The remote on a fake Discord that takes everything, and what it was asked, in order. */
function remote(options = {}) {
  const calls = [];
  const rest = Object.fromEntries(['get', 'put', 'post', 'patch'].map(method => [method, async (route, request) => {
    calls.push({ method, route, body: request?.body });
    return { id: CHANNEL };
  }]));
  const gateway = Object.assign(new EventEmitter(), {
    fetchGatewayInformation: async () => ({ session_start_limit: { remaining: 1 } }),
    connect: async () => { calls.push({ method: 'connect' }); },
    destroy: async () => { calls.push({ method: 'destroy' }); }
  });
  return { calls, rest, gateway, ...createDiscordRemote({ ownerId: OWNER, rest, gateway, minecraft: {}, ...options }) };
}

/** Lets everything pending run until `done`, for a few seconds at most. */
async function until(done) {
  const deadline = Date.now() + 5_000;
  while (!done()) {
    assert.ok(Date.now() < deadline, `in vain: ${done}`);
    await settle();
  }
}

/** The same, while the watch's timer goes round: a check that finds another one going on is lost. */
function untilPolled(t, done) {
  return until(() => {
    if (done()) return true;
    t.mock.timers.tick(POLL_MS);
    return false;
  });
}

function captureLogs(t) {
  const lines = [];
  for (const method of ['log', 'warn']) t.mock.method(console, method, (...args) => { lines.push(format(...args)); });
  return lines;
}

test('the remote watches from the registration of its commands until it stops', { timeout: 10_000 }, async (t) => {
  captureLogs(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  let ticks = 0;
  let register;
  const link = remote({ watch: { tick: async () => { ticks += 1; } } });
  link.rest.put = () => new Promise((resolve) => { register = resolve; });
  // The gateway never answers: the watch does not wait for it.
  link.gateway.fetchGatewayInformation = () => new Promise(() => {});
  void link.run();
  await until(() => register);
  t.mock.timers.tick(2 * POLL_MS);
  assert.equal(ticks, 0);

  register();
  await until(() => ticks);
  assert.equal(ticks, 1);
  t.mock.timers.tick(POLL_MS - 1);
  assert.equal(ticks, 1);
  t.mock.timers.tick(1);
  assert.equal(ticks, 2);
  t.mock.timers.tick(3 * POLL_MS);
  assert.equal(ticks, 5);

  link.gateway.destroy = async () => { t.mock.timers.tick(5 * POLL_MS); };
  await link.stop();
  t.mock.timers.tick(5 * POLL_MS);
  assert.equal(ticks, 5);
});

test('the five commands work while the watch fails at everything', { timeout: 10_000 }, async (t) => {
  const logs = captureLogs(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  let time = 0;
  let notified = 0;
  const watch = createWhatsAppWatch({
    probe: async () => { throw new Error('probe broken'); },
    notify: async () => {
      notified += 1;
      throw refusal();
    },
    store: createWatchStore(path.join(tempDir, 'failing', 'remoteWatch.json')),
    now: () => { time += RETRY_AFTER_MS; return time; },
    log: { info() {}, warn: line => logs.push(line) }
  });
  const pc = { server: 'stopped', players: null, address: null };
  const link = remote({
    watch,
    minecraft: {
      status: async () => ({ pc, booting: false }),
      start: async () => ({ pc }),
      stopServer: async () => pc,
      powerOn: async () => ({ woken: true }),
      shutdown: async () => ({ outcome: 'shutting_down', server: 'stopped' })
    }
  });
  void link.run();
  await until(() => link.calls.some(({ method }) => method === 'connect'));
  const expected = {
    'stato': 'Il PC è acceso. Il server Minecraft è spento.',
    'server-accendi': 'Fatto: il server Minecraft è acceso.',
    'server-spegni': 'Fatto: server Minecraft fermato, il PC resta acceso.',
    'pc-accendi': 'Fatto: il PC è acceso.',
    'pc-spegni': 'Fatto: il PC si sta spegnendo.'
  };
  for (const [name, text] of Object.entries(expected)) {
    const before = notified;
    await untilPolled(t, () => notified > before);
    link.gateway.emit('dispatch', {
      data: {
        t: 'INTERACTION_CREATE',
        d: { id: `id-${name}`, token: `token-${name}`, application_id: CHANNEL, type: 2, context: 1, data: { name }, user: { id: OWNER } }
      }
    });
    const edit = Routes.webhookMessage(CHANNEL, `token-${name}`);
    await until(() => link.calls.some(({ route }) => route === edit));
    assert.equal(link.calls.find(({ route }) => route === edit).body.content, text);
  }
  assert.ok(logs.some(line => line.includes('Cannot send messages to this user')), logs.join('\n'));
  await link.stop();
});

test('unless told otherwise, the remote asks GemiX\'s own server, writes to the owner and remembers it', { timeout: 20_000 }, async (t) => {
  const logs = captureLogs(t);
  const asked = [];
  let status = 'connecting';
  const port = await httpServer(t, (req, res) => {
    asked.push([req.url, req.headers['x-notify-secret']]);
    res.end(JSON.stringify({ whatsapp: status }));
  });
  const settings = { GEMIX_NOTIFY_BIND: '127.0.0.1', INTERNAL_SERVER_PORT: port, GEMIX_NOTIFY_SECRET: 'internal-secret' };
  const configured = Object.fromEntries(Object.keys(settings).map(key => [key, envConfig[key]]));
  Object.assign(envConfig, settings);
  t.after(() => Object.assign(envConfig, configured));
  t.mock.timers.enable({ apis: ['setInterval'] });
  const clock = performance.now.bind(performance);
  let ahead = 0;
  t.mock.method(performance, 'now', () => clock() + ahead);

  const link = remote();
  void link.run();
  const written = () => link.calls.filter(({ route }) => route === Routes.channelMessages(CHANNEL)).map(({ body }) => body.content);
  /** What was saved once `count` messages were out: the check after a message starts when that one's end is on disk. */
  const savedAfter = async (count) => {
    await untilPolled(t, () => written().length === count);
    const checks = asked.length;
    await untilPolled(t, () => asked.length > checks);
    return JSON.parse(fs.readFileSync(path.join(constants.DATA_DIR, 'remoteWatch.json'), 'utf8'));
  };
  await until(() => logs.some(line => line.includes('WhatsApp status of GemiX: connecting')));
  assert.deepEqual(asked, [['/health', 'internal-secret']]);
  ahead += DOWN_AFTER_MS;
  assert.deepEqual(await savedAfter(1), { alerted: true });
  assert.deepEqual(written(), [DOWN_TEXTS.connecting]);
  assert.deepEqual(link.calls.find(({ route }) => route === Routes.userChannels()).body, { recipient_id: OWNER });

  status = 'ready';
  await untilPolled(t, () => logs.some(line => line.includes('WhatsApp status of GemiX: ready')));
  ahead += BACK_AFTER_MS;
  assert.deepEqual(await savedAfter(2), { alerted: false });
  assert.deepEqual(written(), [DOWN_TEXTS.connecting, BACK_TEXT]);
  assert.doesNotMatch(logs.join('\n'), new RegExp(`internal-secret|${OWNER}`));
  await link.stop();
});

test('the watch ticks once at start, and its timer alone does not keep the remote running', () => {
  const moduleUrl = file => new URL(`../src/${file}`, import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    (await import('${moduleUrl('config/processRole.js')}')).declareProcessRole('remote');
    const { createDiscordRemote } = await import('${moduleUrl('remote/discordRemote.js')}');
    let ticks = 0;
    void createDiscordRemote({
      rest: { get: async () => ({ id: '${CHANNEL}' }), put: async () => {} },
      gateway: {
        on() {},
        fetchGatewayInformation: async () => ({ session_start_limit: { remaining: 1 } }),
        connect: async () => {}
      },
      watch: { tick: async () => { ticks += 1; } }
    }).run();
    process.on('exit', () => console.log('ticks: ' + ticks));
  `], {
    cwd: tempDir,
    env: {
      DISCORD_BOT_TOKEN: 'test-bot-token',
      DISCORD_OWNER_ID: OWNER,
      MINECRAFT_PC_HOST: '192.0.2.10',
      MINECRAFT_PC_MAC: '00:00:5e:00:53:01',
      MINECRAFT_AGENT_TOKEN: 'test-token'
    },
    encoding: 'utf8',
    timeout: 20_000
  });
  assert.equal(child.status, 0, child.stderr);
  assert.ok(child.stdout.includes('ticks: 1'), child.stdout);
});

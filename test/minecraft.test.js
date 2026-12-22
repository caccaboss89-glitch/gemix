// test/minecraft.test.js
//
// The Minecraft server on the admin's PC: the RCON client, the PC agent's
// request handling, the shared power controller and the tools only listed
// players get on WhatsApp.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import constants from '../src/config/constants.js';
import envConfig from '../src/config/env.js';
import { getToolsForUser, isDeferredTool } from '../src/ai/tools.js';
import { MinecraftError, createMinecraftController } from '../src/minecraft/controller.js';
import { createAgentHandler } from '../src/minecraft/pcAgent.js';
import { decodePackets, encodePacket, runRconCommand } from '../src/minecraft/rcon.js';
import { magicPacket } from '../src/minecraft/wakeOnLan.js';
import { MINECRAFT_TOOL_EXECUTORS } from '../src/tools/executors/minecraft.js';

/** A fake RCON server: answers the login, then each command with its `replies` parts, one packet each. */
async function fakeRconServer({ password, replies }) {
  const server = net.createServer((socket) => {
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      const decoded = decodePackets(Buffer.concat([pending, chunk]));
      pending = decoded.rest;
      for (const packet of decoded.packets) {
        if (packet.type === 3) {
          socket.write(encodePacket(packet.payload === password ? packet.id : -1, 2, ''));
        } else if (packet.type === 2) {
          for (const part of replies[packet.payload] || []) socket.write(encodePacket(packet.id, 0, part));
        } else {
          socket.write(encodePacket(packet.id, 0, `Unknown request ${packet.type}`));
        }
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { port: server.address().port, close: () => new Promise(resolve => server.close(resolve)) };
}

test('RCON joins a reply split over several packets and strips formatting codes', async () => {
  const rcon = await fakeRconServer({
    password: 'secret',
    replies: { list: ['There are 1 of a max of 20 players online: ', '§aSteve'] }
  });
  try {
    const reply = await runRconCommand({ host: '127.0.0.1', port: rcon.port, password: 'secret', command: 'list' });
    assert.equal(reply, 'There are 1 of a max of 20 players online: Steve');
    await assert.rejects(
      runRconCommand({ host: '127.0.0.1', port: rcon.port, password: 'wrong', command: 'list' }),
      /refused the password/
    );
  } finally {
    await rcon.close();
  }
});

test('the magic packet is six 0xFF bytes and the MAC sixteen times', () => {
  const packet = magicPacket('60:CF:84:AE:03:33');
  assert.equal(packet.length, 102);
  assert.deepEqual([...packet.subarray(0, 6)], Array(6).fill(0xff));
  assert.equal(packet.subarray(96).toString('hex'), '60cf84ae0333');
  assert.throws(() => magicPacket('nope'), /not a MAC/);
});

function makeServerDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemix-mc-'));
  fs.writeFileSync(path.join(dir, 'server.properties'),
    'enable-rcon=true\nrcon.password=pw\nrcon.port=25575\nserver-port=58256\n');
  fs.writeFileSync(path.join(dir, 'ddns.conf'), 'HOSTNAME=example.duckdns.org\nTOKEN=hidden\n');
  fs.mkdirSync(path.join(dir, 'logs'));
  fs.writeFileSync(path.join(dir, 'logs', 'latest.log'), '[10:00:00] Done (12.3s)!\n');
  return dir;
}

function fakePc() {
  const pc = { javaRunning: false, rconUp: false, launches: 0, poweredOff: false, commands: [] };
  pc.deps = {
    probe: async () => ({ javaRunning: pc.javaRunning }),
    rcon: async ({ command }) => {
      if (!pc.rconUp) throw new Error('ECONNREFUSED');
      pc.commands.push(command);
      if (command === 'stop') {
        pc.rconUp = false;
        pc.javaRunning = false;
      }
      return command === 'list' ? 'There are 0 of a max of 20 players online: ' : `ran ${command}`;
    },
    launch: () => { pc.launches += 1; },
    powerOff: async () => { pc.poweredOff = true; },
    sleep: async () => {}
  };
  return pc;
}

test('the PC agent starts the server once, runs commands only while it is up, and reports the address', async () => {
  const dir = makeServerDir();
  const pc = fakePc();
  const handle = createAgentHandler({ scriptPath: path.join(dir, 'start.bat'), childEnv: {}, ...pc.deps });

  const stopped = await handle('GET', '/status');
  assert.equal(stopped.server, 'stopped');
  assert.equal(stopped.address, 'example.duckdns.org:58256');
  await assert.rejects(handle('POST', '/command', { command: 'time set day' }), { code: 'stopped', status: 409 });

  assert.equal((await handle('POST', '/start')).server, 'starting');
  assert.equal((await handle('POST', '/start')).server, 'starting');
  assert.equal(pc.launches, 1);

  pc.javaRunning = true;
  pc.rconUp = true;
  const running = await handle('GET', '/status');
  assert.equal(running.server, 'running');
  assert.equal(running.players, 'There are 0 of a max of 20 players online:');
  const result = await handle('POST', '/command', { command: '/time set day' });
  assert.equal(result.reply, 'ran time set day');

  const afterStop = await handle('POST', '/command', { command: 'stop' });
  assert.equal(afterStop.server, 'stopped');
  assert.ok(pc.commands.includes('stop'));
});

test('the PC agent notifies the admin of a requested start, once, and never fails it', async () => {
  const dir = makeServerDir();
  const pc = fakePc();
  const notices = [];
  const notify = async notice => { notices.push(notice); throw new Error('no desktop'); };
  const handle = createAgentHandler({ scriptPath: path.join(dir, 'start.bat'), childEnv: {}, ...pc.deps, notify });

  assert.equal((await handle('POST', '/start', { requester: ' Mario ' })).server, 'starting');
  await handle('POST', '/start', { requester: 'Luigi' });
  assert.deepEqual(notices, [{ title: 'Server Minecraft in avvio', body: 'Mario ha chiesto a GemiX di avviarlo.' }]);

  pc.javaRunning = false;
  const quiet = createAgentHandler({ scriptPath: path.join(dir, 'start.bat'), childEnv: {}, ...pc.deps, notify });
  await quiet('POST', '/start');
  assert.equal(notices.length, 1);
});

test('the PC agent stops the server before turning the PC off', async () => {
  const dir = makeServerDir();
  const pc = fakePc();
  const handle = createAgentHandler({ scriptPath: path.join(dir, 'start.bat'), childEnv: {}, ...pc.deps });
  pc.javaRunning = true;
  pc.rconUp = true;
  await handle('POST', '/shutdown');
  assert.ok(pc.commands.includes('stop'));
  assert.equal(pc.poweredOff, true);
});

test('a stop that times out is sent again by the next stop', async () => {
  const dir = makeServerDir();
  const pc = fakePc();
  let clock = 0;
  const rcon = async ({ command }) => {
    pc.commands.push(command);
    return '';
  };
  const handle = createAgentHandler({
    scriptPath: path.join(dir, 'start.bat'),
    childEnv: {},
    ...pc.deps,
    rcon,
    sleep: async ms => { clock += ms; },
    now: () => clock
  });
  pc.javaRunning = true;
  await assert.rejects(handle('POST', '/stop'), { code: 'stop_timeout', status: 504 });
  await assert.rejects(handle('POST', '/stop'), { code: 'stop_timeout', status: 504 });
  assert.deepEqual(pc.commands.filter(command => command === 'stop'), ['stop', 'stop']);
});

test('the PC agent needs RCON enabled in server.properties', async () => {
  const dir = makeServerDir();
  fs.writeFileSync(path.join(dir, 'server.properties'), 'enable-rcon=false\n');
  const pc = fakePc();
  pc.javaRunning = true;
  const handle = createAgentHandler({ scriptPath: path.join(dir, 'start.bat'), childEnv: {}, ...pc.deps });
  await assert.rejects(handle('GET', '/status'), { code: 'rcon_disabled' });
});

/** A PC behind the controller: off until woken, then booting for two polls. */
function fakeAgent({ on = false } = {}) {
  const pc = { on, booting: false, server: 'stopped', wakes: 0, starts: 0, bootPolls: 0, shutdowns: 0 };
  pc.wake = async () => {
    pc.wakes += 1;
    pc.booting = true;
  };
  pc.agent = async (method, route) => {
    if (!pc.on) {
      if (!pc.booting || ++pc.bootPolls < 2) throw new TypeError('fetch failed');
      pc.on = true;
      pc.booting = false;
    }
    const status = () => ({ server: pc.server, players: null, address: 'a:1' });
    if (route === '/status') {
      if (pc.server === 'starting') pc.server = 'running';
      return status();
    }
    if (route === '/start') {
      pc.starts += 1;
      pc.server = 'starting';
      return status();
    }
    if (route === '/shutdown') {
      pc.shutdowns += 1;
      pc.on = false;
      pc.server = 'stopped';
      return { shuttingDown: true, console: '' };
    }
    throw new Error(`unexpected ${route}`);
  };
  return pc;
}

test('concurrent starts wake the PC and launch the server once, and every chat hears the progress', async () => {
  let clock = Date.parse('2026-10-14T15:00:00.000Z');
  const pc = fakeAgent();
  const controller = createMinecraftController({
    agent: pc.agent,
    wake: pc.wake,
    sleep: async (ms) => { clock += ms; await new Promise(resolve => setImmediate(resolve)); },
    now: () => clock
  });
  const heard = { first: [], second: [] };
  const [first, second] = await Promise.all([
    controller.start({ onPhase: (phase, joined) => heard.first.push([phase, joined]) }),
    controller.start({ onPhase: (phase, joined) => heard.second.push([phase, joined]) })
  ]);
  assert.equal(first.pc.server, 'running');
  assert.equal(second.joined, true);
  assert.equal(pc.wakes, 1);
  assert.equal(pc.starts, 1);
  assert.deepEqual(heard.first, [['waking', false], ['starting', false]]);
  assert.deepEqual(heard.second, [['waking', true], ['starting', true]]);

  const shutdown = await controller.shutdown();
  assert.equal(shutdown.outcome, 'shutting_down');
  assert.equal(shutdown.server, 'running');
  assert.equal((await controller.shutdown()).outcome, 'already_off');
  assert.equal(pc.shutdowns, 1);
});

test('a power-on wakes the PC without starting the server, and shares the wake-up with a start', async () => {
  const pc = fakeAgent();
  const controller = createMinecraftController({
    agent: pc.agent,
    wake: pc.wake,
    sleep: async () => { await new Promise(resolve => setImmediate(resolve)); }
  });
  const [powered, started] = await Promise.all([controller.powerOn(), controller.start({ isAdmin: true })]);
  assert.equal(powered.woken, true);
  assert.equal(started.pc.server, 'running');
  assert.equal(pc.wakes, 1);
  assert.equal(pc.starts, 1);

  const alone = fakeAgent();
  const onlyPower = createMinecraftController({ agent: alone.agent, wake: alone.wake, sleep: async () => {} });
  assert.equal((await onlyPower.powerOn()).woken, true);
  assert.equal((await onlyPower.powerOn()).woken, false);
  assert.equal(alone.starts, 0);
  assert.equal(alone.server, 'stopped');
});

test('a shutdown is refused while the PC is being turned on', async () => {
  const pc = fakeAgent();
  const controller = createMinecraftController({
    agent: pc.agent,
    wake: pc.wake,
    sleep: async () => { await new Promise(resolve => setImmediate(resolve)); }
  });
  const powering = controller.powerOn();
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(controller.shutdown(), { code: 'waking' });
  assert.equal((await powering).woken, true);
});

test('the agent hears who asked, whether the PC was already on or woken for the start', async () => {
  const bodies = [];
  const asking = on => {
    const pc = fakeAgent({ on });
    const agent = pc.agent;
    pc.agent = async (method, route, opts) => {
      if (route === '/start') bodies.push(opts.body);
      return agent(method, route, opts);
    };
    return createMinecraftController({
      agent: pc.agent,
      wake: pc.wake,
      sleep: async () => {},
      now: () => Date.parse('2026-10-14T15:00:00.000Z')
    });
  };
  await asking(true).start({ requester: 'Mario' });
  await asking(false).start({ requester: 'Mario' });
  assert.deepEqual(bodies, [{ requester: 'Mario' }, { requester: 'Mario' }]);
});

/** A controller whose clock stands still at `iso`. */
function controllerAt(iso, pc) {
  return createMinecraftController({
    agent: pc.agent,
    wake: pc.wake,
    sleep: async () => { await new Promise(resolve => setImmediate(resolve)); },
    now: () => Date.parse(iso)
  });
}

test('from 00:00 to 08:00 Rome time only the admin can start a PC that is off', async () => {
  const night = '2026-10-14T22:30:00.000Z'; // 00:30 in Rome (CEST)

  const refused = fakeAgent();
  await assert.rejects(controllerAt(night, refused).start(), { code: 'quiet_hours', message: /go to sleep/ });
  assert.equal(refused.wakes, 0);
  assert.equal(refused.starts, 0);

  const admin = fakeAgent();
  assert.equal((await controllerAt(night, admin).start({ isAdmin: true })).pc.server, 'running');
  assert.equal(admin.wakes, 1);

  // A PC that is already on is not turned on by anyone, so a player can use it.
  const on = fakeAgent({ on: true });
  assert.equal((await controllerAt(night, on).start()).pc.server, 'running');
  assert.equal(on.wakes, 0);
});

test('a player at night joins a wake-up the admin began, and the admin joining a player\'s start lifts the limit', async () => {
  const night = '2026-10-14T22:30:00.000Z';

  const powered = fakeAgent();
  const byAdmin = controllerAt(night, powered);
  const [power, joined] = await Promise.all([byAdmin.powerOn(), byAdmin.start()]);
  assert.equal(power.woken, true);
  assert.equal(joined.pc.server, 'running');
  assert.equal(powered.wakes, 1);

  const shared = fakeAgent();
  const both = controllerAt(night, shared);
  const [player, admin] = await Promise.all([both.start(), both.start({ isAdmin: true })]);
  assert.equal(player.pc.server, 'running');
  assert.equal(admin.joined, true);
  assert.equal(shared.wakes, 1);

  // A refused start leaves nothing behind: the admin can start right after.
  const after = fakeAgent();
  const controller = controllerAt(night, after);
  await assert.rejects(controller.start(), { code: 'quiet_hours' });
  assert.equal((await controller.start({ isAdmin: true })).pc.server, 'running');
});

test('the quiet hours end at 08:00 Rome time, in summer and winter time alike', async () => {
  const cases = [
    ['2026-10-14T05:59:00.000Z', false], // 07:59 CEST
    ['2026-10-14T06:00:00.000Z', true], // 08:00 CEST
    ['2026-10-14T21:59:00.000Z', true], // 23:59 CEST
    ['2026-10-14T22:00:00.000Z', false], // 00:00 CEST
    ['2026-12-01T06:59:00.000Z', false], // 07:59 CET
    ['2026-12-01T07:00:00.000Z', true], // 08:00 CET
    ['2026-12-01T22:59:00.000Z', true], // 23:59 CET
    ['2026-12-01T23:00:00.000Z', false] // 00:00 CET
  ];
  for (const [iso, allowed] of cases) {
    const pc = fakeAgent();
    const attempt = controllerAt(iso, pc).start();
    if (allowed) assert.equal((await attempt).pc.server, 'running', iso);
    else await assert.rejects(attempt, { code: 'quiet_hours' }, iso);
  }
});

test('a shutdown is refused while a start is under way', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const pc = fakeAgent({ on: true });
  const controller = createMinecraftController({
    agent: async (...args) => { await gate; return pc.agent(...args); },
    wake: pc.wake,
    sleep: async () => {}
  });
  const starting = controller.start();
  await assert.rejects(controller.shutdown(), { code: 'starting' });
  release();
  assert.equal((await starting).pc.server, 'running');
});

test('the Minecraft tools reach only listed players on WhatsApp, wait to be loaded, and only the admin powers the PC', (t) => {
  const saved = {
    MINECRAFT_ENABLED: envConfig.MINECRAFT_ENABLED,
    MINECRAFT_PC_HOST: envConfig.MINECRAFT_PC_HOST,
    MINECRAFT_PC_MAC: envConfig.MINECRAFT_PC_MAC,
    MINECRAFT_AGENT_TOKEN: envConfig.MINECRAFT_AGENT_TOKEN
  };
  Object.assign(envConfig, {
    MINECRAFT_ENABLED: true,
    MINECRAFT_PC_HOST: '192.0.2.10',
    MINECRAFT_PC_MAC: '00:00:5e:00:53:01',
    MINECRAFT_AGENT_TOKEN: 't'
  });
  t.after(() => Object.assign(envConfig, saved));

  const toolNames = ctx => getToolsForUser(ctx).map(tool => tool.function?.name);
  const player = { isActiveMember: false, isMinecraftPlayer: true, platform: constants.PLATFORM_WA_DEDICATED, isGroup: true };
  assert.ok(toolNames(player).includes('minecraft_server'));
  assert.ok(toolNames(player).includes('minecraft_command'));
  assert.ok(isDeferredTool('minecraft_server') && isDeferredTool('minecraft_command'));
  assert.ok(isDeferredTool('pc_power'));
  assert.ok(!toolNames(player).includes('pc_power'));
  const admin = { ...player, isActiveMember: true, isAdmin: true, isMinecraftPlayer: false };
  assert.ok(toolNames(admin).includes('pc_power'));
  assert.ok(!toolNames(admin).includes('minecraft_server'));
  assert.ok(toolNames({ ...admin, isMinecraftPlayer: true }).includes('minecraft_server'));
  assert.ok(!toolNames({ ...admin, platform: constants.PLATFORM_DISCORD }).includes('pc_power'));
  assert.ok(!toolNames({ ...player, isMinecraftPlayer: false }).includes('minecraft_server'));
  assert.ok(!toolNames({ ...player, platform: constants.PLATFORM_DISCORD, isActiveMember: true }).includes('minecraft_server'));

  envConfig.MINECRAFT_ENABLED = false;
  assert.ok(!toolNames(player).includes('minecraft_server'));
  assert.ok(!toolNames(admin).includes('pc_power'));
  envConfig.MINECRAFT_ENABLED = true;
  envConfig.MINECRAFT_AGENT_TOKEN = '';
  assert.ok(!toolNames(player).includes('minecraft_server'));
});

/** A promise the test settles by hand. */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets every continuation that is not held run. */
const settle = () => new Promise(resolve => setImmediate(resolve));

/** Follows a request the test is holding, so that its rejection is never left unhandled. */
function track(promise) {
  const request = { settled: false };
  request.done = promise.then(
    (value) => {
      request.settled = true;
      return { value };
    },
    (error) => {
      request.settled = true;
      return { error };
    }
  );
  return request;
}

/**
 * The agent's handler on a fake PC with its own clock. `pc.hold(step)` makes the
 * next `probe`, `stop` command or `powerOff` wait until the test settles it.
 */
function agentOnFakePc({ javaRunning = false } = {}) {
  const pc = {
    javaRunning,
    ignoresStop: false,
    launches: 0,
    powerOffs: 0,
    notices: [],
    clock: Date.parse('2026-10-14T15:00:00.000Z')
  };
  const held = new Map();
  pc.hold = (step) => {
    const gate = deferred();
    held.set(step, gate);
    return gate;
  };
  const pass = async (step) => {
    const gate = held.get(step);
    held.delete(step);
    await gate?.promise;
  };
  pc.handle = createAgentHandler({
    scriptPath: path.join(makeServerDir(), 'start.bat'),
    childEnv: {},
    probe: async () => {
      await pass('probe');
      return { javaRunning: pc.javaRunning };
    },
    rcon: async ({ command }) => {
      if (command === 'stop') {
        await pass('stop');
        if (!pc.ignoresStop) pc.javaRunning = false;
      }
      return '';
    },
    launch: () => { pc.launches += 1; },
    powerOff: async () => {
      pc.powerOffs += 1;
      await pass('powerOff');
    },
    notify: async (notice) => { pc.notices.push(notice); },
    sleep: async (ms) => { pc.clock += ms; },
    now: () => pc.clock
  });
  pc.start = body => pc.handle('POST', '/start', body);
  pc.shutdown = () => pc.handle('POST', '/shutdown');
  pc.status = () => pc.handle('GET', '/status');
  return pc;
}

const REFUSED_AS_SHUTTING_DOWN = { code: 'shutting_down', status: 409 };

test('two starts asked together launch the server once and both answer starting', async () => {
  const together = agentOnFakePc();
  const both = await Promise.all([together.start({ requester: 'Mario' }), together.start({ requester: 'Luigi' })]);
  assert.deepEqual(both.map(reply => reply.server), ['starting', 'starting']);
  assert.equal(together.launches, 1);
  assert.equal(together.notices.length, 1);

  const overlapping = agentOnFakePc();
  const reading = overlapping.hold('probe');
  const first = track(overlapping.start());
  await settle();
  const second = track(overlapping.start());
  await settle();
  reading.resolve();
  assert.equal((await first.done).value?.server, 'starting');
  assert.equal((await second.done).value?.server, 'starting');
  assert.equal(overlapping.launches, 1);
});

test('a start that fails does not stand in the way of the next one', async () => {
  const pc = agentOnFakePc();
  const reading = pc.hold('probe');
  const failing = track(pc.start());
  await settle();
  reading.reject(new Error('probe failed'));
  assert.equal((await failing.done).error?.message, 'probe failed');
  assert.equal((await pc.start()).server, 'starting');
  assert.equal(pc.launches, 1);
});

test('a shutdown asked while a start is being served waits for it and is refused', async () => {
  const pc = agentOnFakePc();
  const reading = pc.hold('probe');
  const starting = track(pc.start());
  await settle();
  const stopping = track(pc.shutdown());
  await settle();
  assert.equal(pc.powerOffs, 0);
  assert.equal(stopping.settled, false);

  reading.resolve();
  assert.equal((await starting.done).value?.server, 'starting');
  const { error } = await stopping.done;
  assert.equal(error?.code, 'starting');
  assert.equal(error.status, 409);
  assert.equal(pc.launches, 1);
  assert.equal(pc.powerOffs, 0);

  // The refused shutdown holds nothing back.
  assert.ok(!(await pc.status()).shuttingDown);
  assert.equal((await pc.start()).server, 'starting');
  assert.equal(pc.launches, 1);
  pc.javaRunning = true;
  assert.equal((await pc.shutdown()).shuttingDown, true);
  assert.equal(pc.powerOffs, 1);
});

test('a shutdown waiting for a start that fails then turns the PC off', async () => {
  const pc = agentOnFakePc();
  const reading = pc.hold('probe');
  const starting = track(pc.start());
  await settle();
  const stopping = track(pc.shutdown());
  await settle();
  assert.equal(pc.powerOffs, 0);

  reading.reject(new Error('probe failed'));
  assert.equal((await starting.done).error?.message, 'probe failed');
  assert.equal((await stopping.done).value?.shuttingDown, true);
  assert.equal(pc.launches, 0);
  assert.equal(pc.powerOffs, 1);
  await assert.rejects(pc.start(), REFUSED_AS_SHUTTING_DOWN);
});

test('of two shutdowns waiting for the same start only one turns the PC off', async () => {
  const pc = agentOnFakePc();
  const reading = pc.hold('probe');
  const starting = track(pc.start());
  await settle();
  const first = track(pc.shutdown());
  const second = track(pc.shutdown());
  await settle();

  reading.reject(new Error('probe failed'));
  await starting.done;
  const outcomes = [await first.done, await second.done];
  assert.equal(pc.powerOffs, 1);
  assert.equal(outcomes.filter(outcome => outcome.value?.shuttingDown).length, 1);
  assert.deepEqual(outcomes.filter(outcome => outcome.error).map(outcome => outcome.error.code), ['shutting_down']);
});

test('a start that arrives after a shutdown is refused, even before the shutdown has read the state', async () => {
  const together = agentOnFakePc();
  const first = track(together.shutdown());
  const second = track(together.start());
  assert.equal((await second.done).error?.code, 'shutting_down');
  assert.equal((await first.done).value?.shuttingDown, true);
  assert.equal(together.launches, 0);
  assert.equal(together.powerOffs, 1);

  const pc = agentOnFakePc();
  const reading = pc.hold('probe');
  const stopping = track(pc.shutdown());
  await settle();
  await assert.rejects(pc.start(), REFUSED_AS_SHUTTING_DOWN);
  reading.resolve();
  assert.equal((await stopping.done).value?.shuttingDown, true);
  assert.equal(pc.launches, 0);
  assert.equal(pc.powerOffs, 1);
});

test('while a shutdown is stopping the server, starts and further shutdowns are refused', async () => {
  const pc = agentOnFakePc({ javaRunning: true });
  const saving = pc.hold('stop');
  const stopping = track(pc.shutdown());
  await settle();

  assert.equal((await pc.status()).shuttingDown, true);
  await assert.rejects(pc.start(), REFUSED_AS_SHUTTING_DOWN);
  await assert.rejects(pc.shutdown(), REFUSED_AS_SHUTTING_DOWN);
  assert.equal(pc.powerOffs, 0);
  pc.clock += 60 * 60 * 1000;
  await assert.rejects(pc.start(), REFUSED_AS_SHUTTING_DOWN);

  // The countdown is counted from the power-off, however long the server took to stop.
  pc.clock += 110_000;
  saving.resolve();
  assert.equal((await stopping.done).value?.shuttingDown, true);
  pc.clock += 15_000;
  await assert.rejects(pc.start(), REFUSED_AS_SHUTTING_DOWN);
  assert.equal(pc.launches, 0);
  assert.equal(pc.powerOffs, 1);
});

test('while the power-off has not returned, starts and further shutdowns are refused', async () => {
  const pc = agentOnFakePc();
  const poweringOff = pc.hold('powerOff');
  const stopping = track(pc.shutdown());
  await settle();
  assert.equal(pc.powerOffs, 1);

  assert.equal((await pc.status()).shuttingDown, true);
  await assert.rejects(pc.start(), REFUSED_AS_SHUTTING_DOWN);
  await assert.rejects(pc.shutdown(), REFUSED_AS_SHUTTING_DOWN);
  poweringOff.resolve();
  assert.equal((await stopping.done).value?.shuttingDown, true);
  assert.equal(pc.launches, 0);
  assert.equal(pc.powerOffs, 1);
});

test('the agent holds starts back through the countdown, and lets them through if the PC stays on', async () => {
  const pc = agentOnFakePc();
  await pc.shutdown();

  for (const elapsed of [0, 15_000]) {
    pc.clock += elapsed;
    const status = await pc.status();
    assert.equal(status.server, 'stopped');
    assert.equal(status.shuttingDown, true);
    await assert.rejects(pc.start({ requester: 'Mario' }), REFUSED_AS_SHUTTING_DOWN);
    await assert.rejects(pc.shutdown(), REFUSED_AS_SHUTTING_DOWN);
  }
  assert.equal(pc.launches, 0);
  assert.equal(pc.powerOffs, 1);
  assert.deepEqual(pc.notices, []);

  pc.clock += 10 * 60 * 1000;
  assert.ok(!(await pc.status()).shuttingDown);
  assert.equal((await pc.start()).server, 'starting');
  assert.equal(pc.launches, 1);
  pc.javaRunning = true;
  assert.equal((await pc.shutdown()).shuttingDown, true);
  assert.equal(pc.powerOffs, 2);
});

test('a shutdown whose stop fails or times out lets starts through at once', async () => {
  const pc = agentOnFakePc({ javaRunning: true });
  const saving = pc.hold('stop');
  const failing = track(pc.shutdown());
  await settle();
  await assert.rejects(pc.start(), REFUSED_AS_SHUTTING_DOWN);
  saving.reject(new Error('connection reset'));
  assert.equal((await failing.done).error?.message, 'connection reset');
  assert.ok(!(await pc.status()).shuttingDown);
  assert.equal((await pc.start()).server, 'running');

  pc.ignoresStop = true;
  await assert.rejects(pc.shutdown(), { code: 'stop_timeout', status: 504 });
  assert.ok(!(await pc.status()).shuttingDown);
  assert.equal((await pc.start()).server, 'running');
  assert.equal(pc.powerOffs, 0);

  pc.javaRunning = false;
  assert.equal((await pc.start()).server, 'starting');
  assert.equal(pc.launches, 1);
});

test('a shutdown whose power-off fails lets starts through at once', async () => {
  const pc = agentOnFakePc();
  const poweringOff = pc.hold('powerOff');
  const failing = track(pc.shutdown());
  await settle();
  await assert.rejects(pc.start(), REFUSED_AS_SHUTTING_DOWN);
  poweringOff.reject(new Error('access denied'));
  assert.equal((await failing.done).error?.message, 'access denied');
  assert.ok(!(await pc.status()).shuttingDown);
  assert.equal((await pc.start()).server, 'starting');
  assert.equal(pc.launches, 1);
});

test('a shutdown that cannot read the state leaves starts working', async () => {
  const pc = agentOnFakePc();
  const reading = pc.hold('probe');
  const failing = track(pc.shutdown());
  await settle();
  reading.reject(new Error('probe failed'));
  assert.equal((await failing.done).error?.message, 'probe failed');
  assert.ok(!(await pc.status()).shuttingDown);
  assert.equal((await pc.start()).server, 'starting');
  assert.equal(pc.launches, 1);
  assert.equal(pc.powerOffs, 0);
});

/** Matches the controller's own refusal of a PC that is shutting down, with `message`. */
const shuttingDownRefusal = message => (error) => {
  assert.ok(error instanceof MinecraftError);
  assert.equal(error.code, 'shutting_down');
  assert.equal(error.message, message);
  return true;
};

test('the controller refuses to start, power on or shut down a PC that says it is shutting down', async () => {
  for (const server of ['stopped', 'stopping', 'running']) {
    let shuttingDown = true;
    const requests = [];
    let wakes = 0;
    const controller = createMinecraftController({
      agent: async (method, route) => {
        requests.push(route);
        if (route === '/status') return { server: shuttingDown ? server : 'running', players: null, address: 'a:1', shuttingDown };
        return { server: 'starting', shuttingDown: true, console: '' };
      },
      wake: async () => { wakes += 1; },
      sleep: async () => {}
    });

    assert.equal((await controller.status()).pc.shuttingDown, true);
    await assert.rejects(
      controller.start({ isAdmin: true }),
      shuttingDownRefusal('The PC is shutting down; it can be started again once it is off.'),
      server
    );
    await assert.rejects(
      controller.powerOn(),
      shuttingDownRefusal('The PC is shutting down; it can be turned on again once it is off.'),
      server
    );
    await assert.rejects(controller.shutdown(), shuttingDownRefusal('The PC is already shutting down.'), server);
    assert.deepEqual(requests.filter(route => route !== '/status'), [], server);
    assert.equal(wakes, 0);

    // A refusal leaves nothing behind in the controller.
    shuttingDown = false;
    assert.equal((await controller.start()).pc.server, 'running');
    assert.equal((await controller.powerOn()).woken, false);
    assert.equal((await controller.shutdown()).outcome, 'shutting_down');
  }
});

/** What both power tools tell the model about the PC when its agent answers `/status` with `reply`. */
async function powerToolMessages(t, reply) {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(reply), { status: 200 }));
  const call = tool => MINECRAFT_TOOL_EXECUTORS[tool]({ args: { action: 'status' }, userCtx: {} });
  return {
    server: (await call('minecraft_server')).message,
    pc: (await call('pc_power')).message
  };
}

test('both power tools tell the model that the PC is shutting down', async (t) => {
  const messages = await powerToolMessages(t, { server: 'stopped', players: null, address: 'a:1', shuttingDown: true });
  assert.deepEqual(messages, { server: 'The PC is shutting down.', pc: 'The PC is shutting down.' });
});

test('an agent that does not report shuttingDown is a PC that is on', async (t) => {
  const messages = await powerToolMessages(t, { server: 'stopped', players: null, address: 'a:1' });
  assert.deepEqual(messages, { server: 'The server is stopped. Players join at a:1.', pc: 'The PC is on.' });
});

test('a shutdown that a starting server refuses is never announced by the status', async () => {
  const pc = agentOnFakePc();
  await pc.start();
  const reading = pc.hold('probe');
  const refused = track(pc.shutdown());
  await settle();

  const status = await pc.status();
  assert.equal(status.server, 'starting');
  assert.ok(!status.shuttingDown);
  reading.resolve();
  assert.equal((await refused.done).error?.code, 'starting');
  assert.ok(!(await pc.status()).shuttingDown);
  assert.equal(pc.powerOffs, 0);
});

test('a failed power-off does not make the next refused shutdown look accepted', async () => {
  const pc = agentOnFakePc();
  const poweringOff = pc.hold('powerOff');
  const failing = track(pc.shutdown());
  await settle();
  poweringOff.reject(new Error('access denied'));
  assert.equal((await failing.done).error?.message, 'access denied');

  await pc.start();
  const reading = pc.hold('probe');
  const refused = track(pc.shutdown());
  await settle();
  const status = await pc.status();
  assert.equal(status.server, 'starting');
  assert.ok(!status.shuttingDown);
  reading.resolve();
  assert.equal((await refused.done).error?.code, 'starting');
});

test('a shutdown asked while the server is stopping is announced until the PC is off', async () => {
  const pc = agentOnFakePc({ javaRunning: true });
  const saving = pc.hold('stop');
  const stopping = track(pc.handle('POST', '/stop'));
  await settle();
  assert.ok(!(await pc.status()).shuttingDown);
  const reading = pc.hold('probe');
  const poweringOff = track(pc.shutdown());
  await settle();
  saving.resolve();
  await settle();
  assert.equal((await pc.status()).shuttingDown, true);
  reading.resolve();
  assert.equal((await stopping.done).value?.shuttingDown, true);
  assert.equal((await poweringOff.done).value?.shuttingDown, true);
  assert.equal((await pc.status()).shuttingDown, true);
  assert.equal(pc.powerOffs, 1);
});

test('stopping the server says that the PC stays on only when it is not shutting down', async (t) => {
  const reply = { server: 'stopped', players: null, address: 'a:1', console: 'Saving worlds' };
  let shuttingDown = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ ...reply, shuttingDown }), { status: 200 }));
  const stop = () => MINECRAFT_TOOL_EXECUTORS.minecraft_server({ args: { action: 'stop' }, userCtx: {} });

  assert.equal((await stop()).message, 'The server is stopped; the PC stays on.');
  shuttingDown = true;
  const stopped = await stop();
  assert.equal(stopped.message, 'The server is stopped, and the PC is shutting down.');
  assert.equal(stopped.pc, 'shutting_down');
  assert.equal(stopped.console, 'Saving worlds');
});

/** An agent on a running server that closes RCON at `stop` and then saves until `pc.exit()`. */
function agentOnSavingServer() {
  const dir = makeServerDir();
  const pc = fakePc();
  let clock = 0;
  pc.javaRunning = true;
  pc.rconUp = true;
  pc.stops = () => pc.commands.filter(command => command === 'stop').length;
  pc.exit = () => {
    fs.appendFileSync(path.join(dir, 'logs', 'latest.log'), 'All dimensions are saved\n');
    pc.javaRunning = false;
  };
  pc.handle = createAgentHandler({
    scriptPath: path.join(dir, 'start.bat'),
    childEnv: {},
    ...pc.deps,
    rcon: async ({ command }) => {
      if (!pc.rconUp) throw new Error('ECONNREFUSED');
      pc.commands.push(command);
      if (command === 'stop') pc.rconUp = false;
      return '';
    },
    launch: () => {
      pc.launches += 1;
      pc.javaRunning = true;
    },
    notify: async () => {},
    sleep: async (ms) => {
      clock += ms;
      await settle();
    },
    now: () => clock
  });
  return pc;
}

test('a stop and a shutdown asked while the other is saving the server share one stop', async () => {
  const stop = ['/stop'];
  const stopCommand = ['/command', { command: 'stop' }];
  const shutdown = ['/shutdown'];
  for (const [first, second] of [[shutdown, stop], [shutdown, stopCommand], [stop, shutdown], [stopCommand, shutdown]]) {
    const order = `${first[0]}, then ${second[0]}`;
    const pc = agentOnSavingServer();
    const saving = track(pc.handle('POST', ...first));
    await settle();
    const joined = track(pc.handle('POST', ...second));
    await settle();
    await settle();

    const status = await pc.handle('GET', '/status');
    assert.equal(status.server, 'stopping', order);
    assert.equal(status.shuttingDown, true, order);
    assert.equal(saving.settled || joined.settled, false, order);
    assert.equal(pc.poweredOff, false, order);

    pc.exit();
    for (const { value } of [await saving.done, await joined.done]) {
      assert.equal(value?.shuttingDown, true, order);
      assert.equal(value.console, 'All dimensions are saved', order);
    }
    assert.equal(pc.stops(), 1, order);
    assert.equal(pc.poweredOff, true, order);
  }
});

test('a start asked before a stop has seen the server exit launches it once the stop is over', async () => {
  const pc = agentOnSavingServer();
  const stopping = track(pc.handle('POST', '/stop'));
  await settle();
  pc.exit();
  const starting = track(pc.handle('POST', '/start'));
  assert.equal((await stopping.done).value?.server, 'stopped');
  assert.equal((await starting.done).value?.server, 'starting');
  assert.equal(pc.launches, 1);
});

test('a start waiting for the server is refused once the PC starts shutting down', async () => {
  for (const server of ['stopped', 'running']) {
    const requests = [];
    const statuses = [{ server: 'stopping' }, { server, shuttingDown: true }];
    const controller = createMinecraftController({
      agent: async (method, route) => {
        requests.push(route);
        return route === '/status' && statuses.length > 1 ? statuses.shift() : statuses[0];
      },
      sleep: async () => {}
    });
    await assert.rejects(
      controller.start({ isAdmin: true }),
      shuttingDownRefusal('The PC is shutting down; it can be started again once it is off.'),
      server
    );
    assert.deepEqual(requests, ['/status', '/status'], server);
  }
});

test('a power-on is refused when the PC it woke is already shutting down', async () => {
  let awake = false;
  const controller = createMinecraftController({
    agent: async () => {
      if (!awake) throw new TypeError('fetch failed');
      return { server: 'stopped', shuttingDown: true };
    },
    wake: async () => { awake = true; },
    sleep: async () => {}
  });
  await assert.rejects(
    controller.powerOn(),
    shuttingDownRefusal('The PC is shutting down; it can be turned on again once it is off.')
  );
  assert.equal(awake, true);
});

test('a stop and a shutdown that together find the server down both say that the PC is going off', async () => {
  for (const order of [['/shutdown', '/stop'], ['/stop', '/shutdown']]) {
    const pc = agentOnFakePc();
    const reading = pc.hold('probe');
    const requests = [];
    for (const route of order) {
      requests.push(track(pc.handle('POST', route)));
      await settle();
    }
    reading.resolve();
    for (const request of requests) assert.equal((await request.done).value?.shuttingDown, true, order.join(', then '));
    assert.equal(pc.powerOffs, 1);
  }
});

test('a stop that fails once the server is down does not fail the start waiting for it', async () => {
  const pc = agentOnFakePc({ javaRunning: true });
  const saving = pc.hold('stop');
  const stopping = track(pc.handle('POST', '/stop'));
  await settle();
  const watching = pc.hold('probe');
  saving.resolve();
  await settle();
  const starting = track(pc.start());
  await settle();
  assert.equal(starting.settled, false);
  assert.equal(pc.launches, 0);

  watching.reject(new Error('probe failed'));
  assert.equal((await stopping.done).error?.message, 'probe failed');
  assert.equal((await starting.done).value?.server, 'starting');
  assert.equal(pc.launches, 1);
});

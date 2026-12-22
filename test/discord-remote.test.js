// test/discord-remote.test.js
//
// The emergency remote: who may command it, what each command does with the
// Minecraft controller and what it answers, how it stays connected to Discord,
// and which modules the program loads. The controller, the Discord responses and
// the gateway are fakes; nothing touches the network.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { format } from 'node:util';
import { REST } from '@discordjs/rest';
import { Linter } from 'eslint';
import envConfig from '../src/config/env.js';
import { AgentReplyError } from '../src/minecraft/agentClient.js';
import { MinecraftError, createMinecraftController } from '../src/minecraft/controller.js';
import { createDiscordRemote } from '../src/remote/discordRemote.js';
import { COMMANDS, commandDefinitions, createInteractionHandler } from '../src/remote/remoteCommands.js';

const OWNER = '100000000000000001';
const STRANGER = '200000000000000002';

const ADDRESS = 'mc.example.invalid:25565';
const PLAYERS = 'There are 1 of a max of 20 players online: Steve';

const REFUSAL = 'Questo telecomando risponde solo al suo proprietario.';
const UNKNOWN = 'Comando non riconosciuto.';
const PC_OFF = 'Il PC è spento, quindi anche il server Minecraft.';
const PENDING = 'Ancora in corso: controlla tra poco con /stato.';
const NOT_ACKNOWLEDGED = 'Comando non eseguito: Discord non lo ha confermato in tempo. Riprova.';

const PROGRESS = {
  waking: {
    started: 'Accendo il PC, ci vorrà qualche minuto...',
    joined: 'Il PC si sta già accendendo...'
  },
  starting: {
    started: 'Avvio il server Minecraft...',
    joined: 'Il server Minecraft si sta già avviando...'
  }
};

const CODE_TEXTS = {
  shutting_down: 'Il PC si sta spegnendo: aspetta che sia spento.',
  starting: 'Il server Minecraft si sta avviando: riprova quando è acceso.',
  waking: 'Il PC si sta accendendo: riprova quando è acceso.',
  stopping: 'Il server Minecraft si sta fermando: riprova tra poco.',
  pc_unreachable: 'Non riuscito: il PC non ha risposto entro cinque minuti dall\'accensione.',
  pc_lost: 'Non riuscito: il PC ha smesso di rispondere mentre il server si avviava.',
  server_failed: 'Non riuscito: il server Minecraft si è chiuso durante l\'avvio.',
  start_timeout: 'Non riuscito: il server Minecraft non è partito entro otto minuti.',
  stop_timeout: 'Non riuscito: il server Minecraft non si è fermato entro due minuti.',
  rcon_disabled: 'Non riuscito: RCON non è attivo in server.properties.'
};

/** What the agent says of a PC that is on, as status() and stopServer() pass it on. */
function pcState(server = 'stopped', extra = {}) {
  return { server, players: null, address: ADDRESS, shuttingDown: false, ...extra };
}

/** Each command, the controller method it calls, and the answer to that method's usual result. */
const CASES = [
  {
    name: 'stato',
    method: 'status',
    result: { pc: pcState(), booting: false },
    text: `Il PC è acceso. Il server Minecraft è spento.\nIndirizzo: ${ADDRESS}`
  },
  {
    name: 'server-accendi',
    method: 'start',
    result: { pc: pcState('running'), joined: false },
    text: `Fatto: il server Minecraft è acceso.\nIndirizzo: ${ADDRESS}`
  },
  {
    name: 'server-spegni',
    method: 'stopServer',
    result: { ...pcState(), console: '' },
    text: 'Fatto: server Minecraft fermato, il PC resta acceso.'
  },
  {
    name: 'pc-accendi',
    method: 'powerOn',
    result: { pc: pcState(), woken: true },
    text: 'Fatto: il PC è acceso.'
  },
  {
    name: 'pc-spegni',
    method: 'shutdown',
    result: { outcome: 'shutting_down', server: 'running', console: '' },
    text: 'Fatto: server Minecraft salvato e fermato, il PC si sta spegnendo.'
  }
];

let interactions = 0;

/** A slash command as Discord sends it: `user` in a private chat, `member` in a server (context 0). */
function command(name, { userId = OWNER, context = 1 } = {}) {
  interactions += 1;
  const interaction = { id: `interaction-${interactions}`, token: `token-${interactions}`, type: 2, context, data: { name } };
  if (context === 0) interaction.member = { user: { id: userId } };
  else interaction.user = { id: userId };
  return interaction;
}

/**
 * A handler on a fake controller and fake responses, all writing to one list of
 * calls. `methods` replaces what a controller method does; without a
 * replacement it resolves to the usual result of its command.
 */
function remote({ methods = {}, respond = {}, replyBudgetMs = 60_000 } = {}) {
  const calls = [];
  const minecraft = {};
  for (const { method, result } of CASES) {
    minecraft[method] = async (options) => {
      calls.push({ kind: 'minecraft', method, options });
      return methods[method] ? methods[method](options) : structuredClone(result);
    };
  }
  const responses = {};
  for (const kind of ['reply', 'defer', 'edit']) {
    responses[kind] = async (interaction, payload) => {
      calls.push({ kind, interaction, payload });
      await respond[kind]?.(interaction, payload);
    };
  }
  const handle = createInteractionHandler({ ownerId: OWNER, minecraft, respond: responses, replyBudgetMs });
  const of = kind => calls.filter(call => call.kind === kind);
  return {
    handle,
    calls,
    controllerCalls: () => of('minecraft').map(call => call.method),
    options: () => of('minecraft').map(call => call.options),
    replies: () => of('reply').map(call => call.payload),
    defers: () => of('defer').map(call => call.payload),
    edits: interaction => of('edit').filter(call => !interaction || call.interaction === interaction).map(call => call.payload)
  };
}

/** Runs one command of the owner and returns the texts its answer was edited to. */
async function answer(name, methods) {
  const rig = remote({ methods });
  await rig.handle(command(name));
  return rig.edits();
}

/** Lets every continuation that is not held run. */
const settle = () => new Promise(resolve => setImmediate(resolve));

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

/** Collects what is logged during the test instead of printing it. */
function captureLogs(t) {
  const lines = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
    t.mock.method(console, method, (...args) => { lines.push(format(...args)); });
  }
  return lines;
}

/** The timer of a reply budget does not by itself keep the process alive. */
function keepAlive(t) {
  const timer = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(timer));
}

/** A controller method that waits for as long as the signal it is given allows. */
function untilBudgetEnds({ signal } = {}) {
  if (!(signal instanceof AbortSignal)) throw new Error('no signal to stop the wait');
  return new Promise(resolve => signal.addEventListener('abort', () => resolve({ pending: true }), { once: true }));
}

function assertRefusedAsStranger(rig, interaction, label) {
  assert.deepEqual(rig.calls.map(call => call.kind), ['reply'], label);
  assert.equal(rig.calls[0].interaction, interaction, label);
  assert.deepEqual(rig.calls[0].payload, { content: REFUSAL, ephemeral: true }, label);
}

test('Discord is told of five commands without options, for the private chats only', () => {
  const descriptions = {
    'stato': 'Dice se il PC e il server Minecraft sono accesi.',
    'server-accendi': 'Accende il PC se serve e avvia il server Minecraft.',
    'server-spegni': 'Salva e ferma il server Minecraft; il PC resta acceso.',
    'pc-accendi': 'Accende il PC senza avviare il server Minecraft.',
    'pc-spegni': 'Ferma il server Minecraft se è acceso e spegne il PC.'
  };
  const byName = (a, b) => a.name.localeCompare(b.name);
  const expected = Object.entries(descriptions).map(([name, description]) => (
    { name, description, type: 1, integration_types: [0, 1], contexts: [1, 2] }
  ));
  assert.ok(COMMANDS);
  assert.deepEqual([...commandDefinitions()].sort(byName), expected.sort(byName));
});

test('a handler cannot be made without the owner\'s ID', () => {
  const respond = { reply: async () => {}, defer: async () => {}, edit: async () => {} };
  for (const ownerId of [undefined, null, '']) {
    assert.throws(() => createInteractionHandler({ ownerId, minecraft: {}, respond, replyBudgetMs: 10 }), String(ownerId));
  }
});

test('anyone but the owner is refused, whatever the command and the chat', async () => {
  const others = [
    STRANGER,
    // IDs that differ from the owner's in one digit, at either end or in length.
    '100000000000000002',
    '300000000000000001',
    OWNER.slice(0, -1),
    `${OWNER}1`,
    `${OWNER} `,
    `<@${OWNER}>`
  ];
  for (const userId of others) {
    for (const { name } of CASES) {
      for (const context of [0, 1, 2]) {
        const rig = remote();
        const interaction = command(name, { userId, context });
        await rig.handle(interaction);
        assertRefusedAsStranger(rig, interaction, `${userId} ${name} ${context}`);
      }
    }
  }
});

test('an interaction that names no user is refused', async () => {
  const nobody = [
    {},
    { user: null },
    { user: {} },
    { user: { id: '' } },
    { member: null },
    { member: {} },
    { member: { user: {} } }
  ];
  for (const who of nobody) {
    const rig = remote();
    const interaction = { id: 'i', token: 't', type: 2, context: 1, data: { name: 'pc-spegni' }, ...who };
    await rig.handle(interaction);
    assertRefusedAsStranger(rig, interaction, JSON.stringify(who));
  }
});

test('a user and a member who disagree give no access', async () => {
  for (const [user, member] of [[OWNER, STRANGER], [STRANGER, OWNER]]) {
    for (const context of [0, 1, 2]) {
      const rig = remote();
      const interaction = {
        ...command('pc-spegni', { context }),
        user: { id: user },
        member: { user: { id: member } }
      };
      await rig.handle(interaction);
      assertRefusedAsStranger(rig, interaction, `user ${user}, member ${member}, context ${context}`);
    }
  }
});

test('a stranger learns nothing from an unknown command or from what is not a command', async () => {
  const sent = [
    command('riavvia', { userId: STRANGER }),
    { ...command('pc-spegni', { userId: STRANGER }), type: 3 },
    { ...command('pc-spegni', { userId: STRANGER }), data: undefined }
  ];
  for (const interaction of sent) {
    const rig = remote();
    await rig.handle(interaction);
    assertRefusedAsStranger(rig, interaction, JSON.stringify(interaction));
  }
});

test('the owner is obeyed both in a private chat and as a member of a server', async () => {
  for (const context of [0, 1, 2]) {
    for (const { name, method, text } of CASES) {
      const rig = remote();
      const interaction = command(name, { context });
      await rig.handle(interaction);
      assert.deepEqual(rig.controllerCalls(), [method], `${name} ${context}`);
      assert.deepEqual(rig.edits(interaction), [text], `${name} ${context}`);
      assert.deepEqual(rig.replies(), [], `${name} ${context}`);
    }
  }
});

test('an unknown command and an interaction that is not a command do nothing', async () => {
  const names = ['riavvia', 'STATO', 'stato ', 'pc_spegni', '', 'constructor', 'toString', '__proto__', 'hasOwnProperty'];
  const sent = [
    ...names.map(name => command(name)),
    // Components, autocompletions and modals are not commands, whatever their data says.
    ...[3, 4, 5].map(type => ({ ...command('pc-spegni'), type })),
    { ...command('pc-spegni'), data: undefined },
    { ...command('pc-spegni'), data: {} }
  ];
  for (const interaction of sent) {
    const label = JSON.stringify(interaction);
    const rig = remote();
    await rig.handle(interaction);
    assert.deepEqual(rig.calls.map(call => call.kind), ['reply'], label);
    assert.equal(rig.calls[0].interaction, interaction, label);
    assert.deepEqual(rig.calls[0].payload, { content: UNKNOWN, ephemeral: true }, label);
  }
});

test('the answer is deferred before the controller is touched, and edited once it is done', async () => {
  for (const { name, method, text } of CASES) {
    const acknowledged = deferred();
    const rig = remote({ respond: { defer: () => acknowledged.promise } });
    const interaction = command(name);
    const handled = rig.handle(interaction);
    await settle();
    assert.deepEqual(rig.calls.map(call => call.kind), ['defer'], name);
    assert.equal(rig.calls[0].interaction, interaction, name);

    acknowledged.resolve();
    await handled;
    assert.deepEqual(rig.calls.map(call => call.kind), ['defer', 'minecraft', 'edit'], name);
    assert.equal(rig.calls[1].method, method, name);
    assert.equal(rig.calls[2].interaction, interaction, name);
    assert.equal(rig.calls[2].payload, text, name);
  }
});

test('the answer is ephemeral everywhere but in the private chat with the bot', async () => {
  for (const [context, ephemeral] of [[1, false], [0, true], [2, true], [undefined, true]]) {
    for (const { name } of CASES) {
      const rig = remote();
      await rig.handle({ ...command(name, { context: context === 0 ? 0 : 1 }), context });
      assert.deepEqual(rig.defers(), [{ ephemeral }], `${name} ${context}`);
    }
  }
});

test('a command whose answer cannot be deferred does nothing, and says so once if it can', async (t) => {
  const logs = captureLogs(t);
  const defer = () => Promise.reject(new Error('Unknown interaction'));
  const edit = () => Promise.reject(new Error('Discord said no'));
  for (const { name } of CASES) {
    for (const respond of [{ defer }, { defer, edit }]) {
      logs.length = 0;
      const rig = remote({ respond });
      const interaction = command(name);
      await rig.handle(interaction);
      await settle();
      assert.deepEqual(rig.controllerCalls(), [], name);
      assert.deepEqual(rig.edits(interaction), [NOT_ACKNOWLEDGED], name);
      assert.deepEqual(rig.replies(), [], name);
      assert.ok(logs.some(line => line.includes('Unknown interaction')), logs.join('\n'));
      assert.equal(logs.some(line => line.includes('Discord said no')), Boolean(respond.edit), logs.join('\n'));
    }
  }
});

test('stato tells whether the PC is off, coming on or going off', async () => {
  assert.deepEqual(await answer('stato', { status: () => ({ pc: null, booting: false }) }), [PC_OFF]);
  assert.deepEqual(await answer('stato', { status: () => ({ pc: null, booting: true }) }), ['Il PC si sta accendendo.']);
  for (const server of ['stopped', 'running', 'stopping']) {
    const status = () => ({ pc: pcState(server, { players: PLAYERS, shuttingDown: true }), booting: false });
    assert.deepEqual(await answer('stato', { status }), ['Il PC si sta spegnendo.'], server);
  }
});

test('stato tells the server\'s state, who is online and the address', async () => {
  const words = { stopped: 'spento', running: 'acceso', starting: 'in avvio', stopping: 'in arresto' };
  for (const [server, word] of Object.entries(words)) {
    const head = `Il PC è acceso. Il server Minecraft è ${word}.`;
    const variants = [
      [{ players: null, address: null }, head],
      [{ players: PLAYERS, address: null }, `${head}\n${PLAYERS}`],
      [{ players: null, address: ADDRESS }, `${head}\nIndirizzo: ${ADDRESS}`],
      [{ players: PLAYERS, address: ADDRESS }, `${head}\n${PLAYERS}\nIndirizzo: ${ADDRESS}`]
    ];
    for (const [extra, text] of variants) {
      const status = () => ({ pc: pcState(server, extra), booting: false });
      assert.deepEqual(await answer('stato', { status }), [text], `${server} ${JSON.stringify(extra)}`);
    }
  }
  // An agent that does not report a shutdown leaves the field out.
  const status = () => ({ pc: { server: 'running', players: null, address: null }, booting: false });
  assert.deepEqual(await answer('stato', { status }), ['Il PC è acceso. Il server Minecraft è acceso.']);
});

test('server-accendi starts as the admin, with no requester, a phase listener and a live signal, on or off', async (t) => {
  const saved = envConfig.MINECRAFT_ENABLED;
  t.after(() => { envConfig.MINECRAFT_ENABLED = saved; });
  for (const enabled of [true, false]) {
    // The switch turns off the model's tools, not the remote.
    envConfig.MINECRAFT_ENABLED = enabled;
    let aborted;
    const rig = remote({
      methods: {
        start: ({ signal }) => {
          aborted = signal.aborted;
          return { pc: pcState('running'), joined: false };
        }
      }
    });
    await rig.handle(command('server-accendi'));
    assert.deepEqual(rig.controllerCalls(), ['start']);
    const [options] = rig.options();
    assert.equal(options.isAdmin, true);
    assert.equal(options.requester, undefined);
    assert.equal(typeof options.onPhase, 'function');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(aborted, false);
  }
});

test('a start or a power-on longer than the reply budget is left running', { timeout: 10_000 }, async (t) => {
  keepAlive(t);
  const replyBudgetMs = 200;
  for (const [name, method] of [['server-accendi', 'start'], ['pc-accendi', 'powerOn']]) {
    const rig = remote({ methods: { [method]: untilBudgetEnds }, replyBudgetMs });
    const asked = performance.now();
    await rig.handle(command(name));
    assert.ok(performance.now() - asked >= replyBudgetMs / 2, name);
    assert.deepEqual(rig.edits(), [PENDING], name);
  }
});

test('the reply budget is counted from each command', async (t) => {
  keepAlive(t);
  for (const [name, method] of [['server-accendi', 'start'], ['pc-accendi', 'powerOn']]) {
    let aborted;
    const rig = remote({
      methods: {
        [method]: ({ signal }) => {
          aborted = signal.aborted;
          return { pending: true };
        }
      },
      replyBudgetMs: 200
    });
    await new Promise(resolve => setTimeout(resolve, 300));
    await rig.handle(command(name));
    assert.equal(aborted, false, name);
    assert.deepEqual(rig.edits(), [PENDING], name);
  }
});

test('every phase of a start edits the answer, then the outcome does', async () => {
  for (const [joined, who] of [[false, 'started'], [true, 'joined']]) {
    const rig = remote({
      methods: {
        start: async ({ onPhase }) => {
          onPhase('waking', joined);
          await settle();
          onPhase('starting', joined);
          await settle();
          return { pc: pcState('running', { address: null }), joined };
        }
      }
    });
    const interaction = command('server-accendi');
    await rig.handle(interaction);
    assert.deepEqual(rig.edits(interaction), [
      PROGRESS.waking[who],
      PROGRESS.starting[who],
      'Fatto: il server Minecraft è acceso.'
    ]);
  }
});

test('server-spegni tells whether the PC stays on, is going off or is off', async () => {
  assert.deepEqual(await answer('server-spegni', { stopServer: () => null }), [PC_OFF]);
  assert.deepEqual(
    await answer('server-spegni', { stopServer: () => ({ ...pcState(), shuttingDown: true, console: 'Stopping' }) }),
    ['Fatto: server Minecraft fermato. Il PC si sta spegnendo.']
  );
  // With the field false or absent the PC stays on.
  for (const result of [{ ...pcState(), console: '' }, { server: 'stopped', players: null, address: null, console: '' }]) {
    assert.deepEqual(
      await answer('server-spegni', { stopServer: () => result }),
      ['Fatto: server Minecraft fermato, il PC resta acceso.']
    );
  }
});

test('pc-accendi tells whether it turned the PC on or found it on', async () => {
  assert.deepEqual(await answer('pc-accendi', { powerOn: () => ({ pc: pcState(), woken: true }) }), ['Fatto: il PC è acceso.']);
  assert.deepEqual(await answer('pc-accendi', { powerOn: () => ({ pc: pcState(), woken: false }) }), ['Il PC era già acceso.']);
  assert.deepEqual(await answer('pc-accendi', { powerOn: () => ({ pending: true }) }), [PENDING]);
});

test('pc-spegni tells what it found', async () => {
  const off = { shutdown: () => ({ outcome: 'already_off' }) };
  assert.deepEqual(await answer('pc-spegni', off), ['Il PC era già spento.']);
  const idle = { shutdown: () => ({ outcome: 'shutting_down', server: 'stopped', console: '' }) };
  assert.deepEqual(await answer('pc-spegni', idle), ['Fatto: il PC si sta spegnendo.']);
  for (const server of ['running', 'stopping']) {
    const busy = { shutdown: () => ({ outcome: 'shutting_down', server, console: 'Saved the game' }) };
    assert.deepEqual(
      await answer('pc-spegni', busy),
      ['Fatto: server Minecraft salvato e fermato, il PC si sta spegnendo.'],
      server
    );
  }
});

test('a refusal of the controller or of the agent is answered with its code\'s text', async (t) => {
  captureLogs(t);
  const refusals = [
    code => new MinecraftError(code, 'The model reads this.'),
    code => new AgentReplyError(409, code, 'The model reads this.')
  ];
  for (const refusal of refusals) {
    for (const [code, text] of Object.entries(CODE_TEXTS)) {
      for (const { name, method } of CASES) {
        const fail = () => { throw refusal(code); };
        assert.deepEqual(await answer(name, { [method]: fail }), [text], `${name} ${code}`);
      }
    }
  }
});

test('a refusal with another code is answered with its message', async (t) => {
  captureLogs(t);
  for (const { name, method } of CASES) {
    for (const error of [
      new MinecraftError('quiet_hours', 'it is night'),
      new AgentReplyError(500, 'no_log', 'it is night')
    ]) {
      const fail = () => { throw error; };
      assert.deepEqual(await answer(name, { [method]: fail }), ['Non riuscito: it is night.'], `${name} ${error.code}`);
    }
  }
  // Without a body the agent's error says the status, and takes the code `internal`.
  const silent = () => { throw new AgentReplyError(500); };
  assert.deepEqual(await answer('stato', { status: silent }), ['Non riuscito: The PC agent answered 500.']);
});

test('any other failure is answered as unexpected, and the handler never rejects', async (t) => {
  captureLogs(t);
  for (const { name, method } of CASES) {
    for (const error of [
      new Error('socket hang up'),
      // A code of a refusal does not make an error one.
      Object.assign(new Error('socket hang up'), { code: 'starting' })
    ]) {
      const fail = () => { throw error; };
      assert.deepEqual(await answer(name, { [method]: fail }), ['Errore inatteso: socket hang up.'], name);
    }
    const [text] = await answer(name, { [method]: () => Promise.reject(null) });
    assert.match(text, /^Errore inatteso/, name);
  }
});

test('a phase that cannot be shown is logged and the start goes on', async (t) => {
  const logs = captureLogs(t);
  let failures = 0;
  const rig = remote({
    methods: {
      // Like the controller, the listener is called and not waited for.
      start: async ({ onPhase }) => {
        onPhase('waking', false);
        onPhase('starting', false);
        await settle();
        return { pc: pcState('running', { address: null }), joined: false };
      }
    },
    respond: {
      edit: (interaction, content) => {
        if (!content.endsWith('...')) return undefined;
        failures += 1;
        return Promise.reject(new Error('Discord said no'));
      }
    }
  });
  await rig.handle(command('server-accendi'));
  await settle();
  assert.equal(failures, 2);
  assert.equal(rig.edits().at(-1), 'Fatto: il server Minecraft è acceso.');
  assert.ok(logs.some(line => line.includes('Discord said no')), logs.join('\n'));
});

test('an outcome that cannot be shown is logged and nothing else is sent', async (t) => {
  const logs = captureLogs(t);
  const edit = () => Promise.reject(new Error('Discord said no'));
  const refused = () => { throw new MinecraftError('starting', 'busy'); };
  const broken = () => { throw new Error('socket hang up'); };
  for (const { name, method, text } of CASES) {
    for (const [fail, expected] of [
      [undefined, text],
      [refused, CODE_TEXTS.starting],
      [broken, 'Errore inatteso: socket hang up.']
    ]) {
      logs.length = 0;
      const rig = remote({ methods: { [method]: fail }, respond: { edit } });
      await rig.handle(command(name));
      await settle();
      assert.deepEqual(rig.controllerCalls(), [method], name);
      assert.deepEqual(rig.edits(), [expected], name);
      assert.deepEqual(rig.replies(), [], name);
      assert.ok(logs.some(line => line.includes('Discord said no')), logs.join('\n'));
    }
  }
});

test('a refusal or an unknown command that cannot be answered is only logged', async (t) => {
  const logs = captureLogs(t);
  for (const interaction of [command('stato', { userId: STRANGER }), command('riavvia')]) {
    logs.length = 0;
    const rig = remote({ respond: { reply: () => Promise.reject(new Error('Discord said no')) } });
    await rig.handle(interaction);
    await settle();
    assert.deepEqual(rig.calls.map(call => call.kind), ['reply']);
    assert.ok(logs.some(line => line.includes('Discord said no')), logs.join('\n'));
  }
});

test('a command being served does not hold up the next one', { timeout: 10_000 }, async () => {
  for (const held of CASES) {
    const gate = deferred();
    const other = CASES.find(entry => entry.name !== held.name);
    const rig = remote({ methods: { [held.method]: () => gate.promise } });
    const first = command(held.name);
    const second = command(other.name, { context: 2 });
    const waiting = rig.handle(first);
    await settle();
    await rig.handle(second);
    assert.deepEqual(rig.edits(second), [other.text], held.name);
    assert.deepEqual(rig.edits(first), [], held.name);
    gate.resolve(structuredClone(held.result));
    await waiting;
    assert.deepEqual(rig.edits(first), [held.text], held.name);
  }
});

test('the owner\'s ID is never written to the log or to an answer', async (t) => {
  const logs = captureLogs(t);
  const fail = () => { throw new Error('socket hang up'); };
  const rigs = [
    remote(),
    remote({ methods: Object.fromEntries(CASES.map(({ method }) => [method, fail])) }),
    remote({ respond: { edit: () => Promise.reject(new Error('Discord said no')) } }),
    remote({ respond: { defer: () => Promise.reject(new Error('Discord said no')) } })
  ];
  for (const rig of rigs) {
    for (const { name } of CASES) await rig.handle(command(name));
    await rig.handle(command('riavvia'));
    await rig.handle(command('stato', { userId: STRANGER }));
    await settle();
    for (const call of rig.calls) {
      if (call.kind !== 'minecraft') assert.ok(!JSON.stringify(call.payload).includes(OWNER));
    }
  }
  assert.ok(!logs.join('\n').includes(OWNER), logs.join('\n'));
});

/**
 * The real controller on a fake PC, off until woken, in an hour when only the
 * admin may have it turned on. `home.hold` keeps a wake-up from going out.
 */
function fakeHome() {
  const home = { on: false, waking: false, server: 'stopped', polls: 0, startBodies: [], hold: null };
  let clock = Date.parse('2026-10-14T22:30:00.000Z');
  const state = () => pcState(home.server, { players: home.server === 'running' ? PLAYERS : null });
  const minecraft = createMinecraftController({
    agent: async (method, route, { body }) => {
      if (!home.on) {
        if (!home.waking || ++home.polls < 2) throw new TypeError('fetch failed');
        home.on = true;
        home.waking = false;
      }
      if (route === '/status') {
        if (home.server === 'starting') home.server = 'running';
        return state();
      }
      if (route === '/start') {
        home.startBodies.push(body);
        home.server = 'starting';
        return state();
      }
      if (route === '/stop') {
        home.server = 'stopped';
        return { ...state(), console: '' };
      }
      if (route === '/shutdown') {
        home.on = false;
        home.polls = 0;
        home.server = 'stopped';
        return { shuttingDown: true, console: '' };
      }
      throw new Error(`unexpected ${route}`);
    },
    wake: async () => {
      await home.hold?.promise;
      home.waking = true;
    },
    sleep: async (ms) => {
      clock += ms;
      await settle();
    },
    now: () => clock
  });
  const edits = [];
  home.handle = createInteractionHandler({
    ownerId: OWNER,
    minecraft,
    respond: {
      reply: async (interaction, { content }) => { edits.push({ interaction, content }); },
      defer: async () => {},
      edit: async (interaction, content) => { edits.push({ interaction, content }); }
    },
    replyBudgetMs: 60_000
  });
  home.edits = interaction => edits.filter(edit => edit.interaction === interaction).map(edit => edit.content);
  home.run = async (name) => {
    const interaction = command(name);
    await home.handle(interaction);
    return home.edits(interaction);
  };
  return home;
}

test('with the real controller the five commands turn a home PC and its server on and off', { timeout: 10_000 }, async (t) => {
  captureLogs(t);
  const home = fakeHome();
  assert.deepEqual(await home.run('stato'), [PC_OFF]);
  assert.deepEqual(await home.run('server-spegni'), [PC_OFF]);
  assert.deepEqual(await home.run('pc-spegni'), ['Il PC era già spento.']);
  assert.deepEqual(await home.run('server-accendi'), [
    PROGRESS.waking.started,
    PROGRESS.starting.started,
    `Fatto: il server Minecraft è acceso.\nIndirizzo: ${ADDRESS}`
  ]);
  assert.deepEqual(home.startBodies, [{}]);
  assert.deepEqual(await home.run('stato'), [
    `Il PC è acceso. Il server Minecraft è acceso.\n${PLAYERS}\nIndirizzo: ${ADDRESS}`
  ]);
  assert.deepEqual(await home.run('server-spegni'), ['Fatto: server Minecraft fermato, il PC resta acceso.']);
  assert.deepEqual(await home.run('pc-accendi'), ['Il PC era già acceso.']);
  assert.deepEqual(await home.run('pc-spegni'), ['Fatto: il PC si sta spegnendo.']);
  assert.deepEqual(await home.run('pc-accendi'), ['Fatto: il PC è acceso.']);
});

test('with the real controller a second start joins the first and a shutdown is refused', { timeout: 10_000 }, async (t) => {
  captureLogs(t);
  const home = fakeHome();
  home.hold = deferred();
  const first = command('server-accendi');
  const second = command('server-accendi', { context: 2 });
  const starting = [home.handle(first), home.handle(second)];
  await settle();
  assert.deepEqual(await home.run('pc-spegni'), [CODE_TEXTS.starting]);
  home.hold.resolve();
  await Promise.all(starting);
  const done = `Fatto: il server Minecraft è acceso.\nIndirizzo: ${ADDRESS}`;
  assert.deepEqual(home.edits(first), [PROGRESS.waking.started, PROGRESS.starting.started, done]);
  assert.deepEqual(home.edits(second), [PROGRESS.waking.joined, PROGRESS.starting.joined, done]);
  assert.equal(home.startBodies.length, 1);
});

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const relative = file => path.relative(ROOT, file).split(path.sep).join('/');

/** What a module imports or re-exports, statically or with import(). */
function importedBy(file) {
  const sources = [];
  const collect = (node) => {
    if (node.source) sources.push(node.source);
  };
  const rule = {
    create: () => ({
      ImportDeclaration: collect,
      ExportNamedDeclaration: collect,
      ExportAllDeclaration: collect,
      ImportExpression: collect
    })
  };
  const problems = new Linter().verify(fs.readFileSync(file, 'utf8'), {
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    plugins: { graph: { rules: { imports: rule } } },
    rules: { 'graph/imports': 'error' }
  });
  assert.deepEqual(problems, [], relative(file));
  return sources.map((source) => {
    assert.equal(typeof source.value, 'string', `${relative(file)} imports a computed path`);
    return source.value;
  });
}

test('the program loads only the remote, the configuration and what drives the PC', () => {
  const entry = path.join(ROOT, 'scripts', 'discord-remote.js');
  const reached = new Set([entry]);
  const packages = new Set();
  for (const file of reached) {
    for (const specifier of importedBy(file)) {
      if (specifier.startsWith('.')) reached.add(path.resolve(path.dirname(file), specifier));
      else if (!isBuiltin(specifier)) packages.add(specifier);
    }
  }
  reached.delete(entry);
  const modules = [...reached].map(relative);
  assert.deepEqual(modules.filter(name => !name.startsWith('src/remote/')).sort(), [
    'src/config/constants.js',
    'src/config/env.js',
    'src/config/processRole.js',
    'src/config/systemMessages.js',
    'src/minecraft/agentClient.js',
    'src/minecraft/controller.js',
    'src/minecraft/wakeOnLan.js',
    'src/utils/httpUrl.js',
    'src/utils/logger.js',
    'src/utils/time.js'
  ]);
  for (const name of ['src/remote/discordRemote.js', 'src/remote/remoteCommands.js', 'src/remote/whatsappWatch.js']) {
    assert.ok(modules.includes(name), name);
  }
  for (const specifier of packages) {
    assert.match(specifier, /^(dotenv\/config$|@discordjs\/(ws|rest)$|discord-api-types\/)/);
  }
});

test('the controller says the emergency remote has one of its own', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'minecraft', 'controller.js'), 'utf8');
  const header = source.split(/\r?\n\r?\n/)[0].replace(/\r?\n?^\/\/ ?/gm, ' ');
  assert.ok(header.includes('the emergency remote (src/remote)'), header);
  assert.doesNotMatch(header, /discord/i);
});

test('a slow edit for a phase does not land on top of the outcome', async () => {
  const slow = deferred();
  const shown = [];
  const rig = remote({
    methods: {
      start: ({ onPhase }) => {
        onPhase('waking', false);
        return { pc: pcState('running', { address: null }), joined: false };
      }
    },
    respond: {
      edit: async (interaction, content) => {
        if (content === PROGRESS.waking.started) await slow.promise;
        shown.push(content);
      }
    }
  });
  const handled = rig.handle(command('server-accendi'));
  await settle();
  slow.resolve();
  await handled;
  assert.deepEqual(shown, [PROGRESS.waking.started, 'Fatto: il server Minecraft è acceso.']);
});

/** What Node throws when every address of a host refuses the connection: no message, only a code. */
function refusedEverywhere() {
  const causes = ['192.0.2.1', '192.0.2.2'].map(address => new Error(`connect ECONNREFUSED ${address}:443`));
  return Object.assign(new AggregateError(causes), { code: 'ECONNREFUSED' });
}

test('an error without a message is told by its code, or by its name', async (t) => {
  const logs = captureLogs(t);
  for (const [error, cause] of [[refusedEverywhere(), 'ECONNREFUSED'], [new TypeError(), 'TypeError']]) {
    const fail = () => Promise.reject(error);
    assert.deepEqual(await answer('stato', { status: fail }), [`Errore inatteso: ${cause}.`]);
    assert.ok(logs.includes(`[RemoteCommands] /stato failed: ${cause}`), logs.join('\n'));
    await remote({ respond: { edit: fail } }).handle(command('stato'));
    assert.ok(logs.includes(`[RemoteCommands] Could not show the answer to /stato: ${cause}`), logs.join('\n'));
    await remote({ respond: { reply: fail } }).handle(command('riavvia'));
    assert.ok(logs.includes(`[RemoteCommands] Could not reply: ${cause}`), logs.join('\n'));
    await remote({ respond: { defer: fail } }).handle(command('stato'));
    assert.ok(logs.some(line => line.endsWith(`could not be acknowledged: ${cause}`)), logs.join('\n'));
  }
});

const SECRET_TOKEN = 'secret-bot-token';
const APPLICATION = '300000000000000003';
const SIGN_IN = 'GET /applications/@me';
const REGISTER = `PUT /applications/${APPLICATION}/commands`;
const ASK_GATEWAY = 'GET /gateway/bot';

/**
 * The remote on Discord's own HTTP client and on a fake gateway. `discord` may
 * answer a request with `{ status, body }` or throw as a broken network does;
 * left undefined, the answer is the one of a Discord that works.
 */
function connection({ discord = () => undefined, methods = {} } = {}) {
  const requests = [];
  const waits = [];
  const ended = [];
  const usual = {
    [SIGN_IN]: { id: APPLICATION },
    [ASK_GATEWAY]: { session_start_limit: { remaining: 1 } }
  };
  const rest = new REST({
    makeRequest: async (url, { method, headers, body }) => {
      const call = `${method} ${new URL(url).pathname.replace('/api/v10', '')}`;
      requests.push({ call, authorization: headers.Authorization, body: body && JSON.parse(body) });
      const { status = 200, body: answered = usual[call] ?? {} } = discord(call) ?? {};
      return new Response(JSON.stringify(answered), { status, headers: { 'content-type': 'application/json' } });
    }
  }).setToken(SECRET_TOKEN);
  const gateway = Object.assign(new EventEmitter(), {
    connects: 0,
    fetchGatewayInformation: () => rest.get('/gateway/bot'),
    connect: async () => { gateway.connects += 1; }
  });
  const minecraft = Object.fromEntries(CASES.map(({ method, result }) => [
    method,
    async (options) => (methods[method] ? methods[method](options) : structuredClone(result))
  ]));
  const { run, stop } = createDiscordRemote({
    ownerId: OWNER,
    minecraft,
    rest,
    gateway,
    watch: { tick: async () => {} },
    // A remote that never stops trying is left waiting, so that its test ends.
    sleep: ms => (waits.push(ms) < 30 ? settle() : new Promise(() => {}))
  });
  return {
    rest,
    gateway,
    requests,
    waits,
    ended,
    stop,
    calls: () => requests.map(({ call }) => call),
    /** Runs the remote until it has connected the gateway or ended. */
    async start() {
      run().then(() => ended.push('resolved'), err => ended.push(err.message));
      for (let i = 0; i < 1_000 && !gateway.connects && !ended.length; i += 1) await settle();
      await settle();
    },
    /** Delivers an interaction and returns the requests it leads to. */
    async deliver(interaction, event = 'INTERACTION_CREATE') {
      const before = requests.length;
      gateway.emit('dispatch', { data: { t: event, d: interaction }, shardId: 0 });
      let count;
      do {
        count = requests.length;
        for (let i = 0; i < 20; i += 1) await settle();
      } while (requests.length > count);
      return requests.slice(before);
    }
  };
}

/** A command as the gateway delivers it, with the token that lets it be answered. */
function delivered(name, options) {
  return { ...command(name, options), application_id: APPLICATION, token: `secret-interaction-token-${interactions}` };
}

test('the remote signs in, registers its commands in one call and then connects', { timeout: 10_000 }, async (t) => {
  const logs = captureLogs(t);
  const link = connection();
  await link.start();
  assert.deepEqual(link.calls(), [SIGN_IN, REGISTER, ASK_GATEWAY]);
  assert.deepEqual(link.requests[1].body, commandDefinitions());
  assert.ok(link.requests.every(({ authorization }) => authorization === `Bot ${SECRET_TOKEN}`));
  assert.equal(link.gateway.connects, 1);
  assert.ok(!logs.some(line => line.includes('Gateway connected')), logs.join('\n'));
  link.gateway.emit('ready', { data: {}, shardId: 0 });
  assert.ok(logs.some(line => line.includes('Gateway connected')), logs.join('\n'));
  assert.deepEqual(link.ended, []);
});

test('start-up calls that fail are repeated ever more slowly, without ending the remote', { timeout: 10_000 }, async (t) => {
  captureLogs(t);
  const failures = { [SIGN_IN]: 8, [REGISTER]: 1, [ASK_GATEWAY]: 2 };
  const link = connection({
    discord: (call) => {
      if (!failures[call]) return undefined;
      failures[call] -= 1;
      if (call === REGISTER) return { status: 403, body: { message: 'Missing Access', code: 50001 } };
      // With no session left the gateway cannot be connected yet.
      if (call === ASK_GATEWAY && failures[call]) return { body: { session_start_limit: { remaining: 0 } } };
      throw new Error('getaddrinfo ENOTFOUND discord.com');
    }
  });
  await link.start();
  assert.deepEqual(link.waits, [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 1_000, 1_000, 2_000]);
  assert.equal(link.gateway.connects, 1);
  assert.deepEqual(link.ended, []);
});

test('a connection refused on every address is logged with its cause', { timeout: 10_000 }, async (t) => {
  const logs = captureLogs(t);
  let refusals = 1;
  const link = connection({
    discord: () => {
      if (refusals) {
        refusals -= 1;
        throw refusedEverywhere();
      }
      return undefined;
    }
  });
  const connect = link.gateway.connect;
  link.gateway.connect = async () => {
    await connect();
    throw refusedEverywhere();
  };
  await link.start();
  link.gateway.emit('error', { error: refusedEverywhere(), shardId: 0 });
  for (const line of [
    'Signing in failed: ECONNREFUSED; trying again in 1s',
    'Gateway connection failed: ECONNREFUSED',
    'Gateway error: ECONNREFUSED'
  ]) {
    assert.ok(logs.includes(`[DiscordRemote] ${line}`), logs.join('\n'));
  }
});

test('a refused token ends the remote, at start-up or on the gateway', { timeout: 10_000 }, async (t) => {
  const logs = captureLogs(t);
  const refusal = /^Discord refused the bot token: check DISCORD_BOT_TOKEN/;
  for (const refused of [SIGN_IN, REGISTER, ASK_GATEWAY]) {
    const link = connection({
      discord: call => (call === refused ? { status: 401, body: { message: '401: Unauthorized', code: 0 } } : undefined)
    });
    await link.start();
    assert.equal(link.calls().at(-1), refused);
    assert.equal(link.gateway.connects, 0, refused);
    assert.equal(link.ended.length, 1, refused);
    assert.match(link.ended[0], refusal);
  }
  const link = connection();
  await link.start();
  link.gateway.emit('closed', { code: 4004, shardId: 0 });
  await settle();
  assert.equal(link.ended.length, 1);
  assert.match(link.ended[0], refusal);
  assert.ok(!logs.join('\n').includes(SECRET_TOKEN), logs.join('\n'));
});

test('no other trouble of the gateway ends the remote or connects it twice, and each is logged once', { timeout: 10_000 }, async (t) => {
  const logs = captureLogs(t);
  const link = connection();
  const connect = link.gateway.connect;
  link.gateway.connect = async () => {
    await connect();
    throw new Error('getaddrinfo ENOTFOUND gateway.discord.gg');
  };
  await link.start();
  const closedLines = () => logs.filter(line => line.includes('closed with code 1006')).length;
  for (let i = 0; i < 5; i += 1) {
    link.gateway.emit('error', { error: new Error('Unexpected server response: 503'), shardId: 0 });
    link.gateway.emit('closed', { code: 1006, shardId: 0 });
  }
  assert.equal(closedLines(), 1);
  assert.equal(logs.filter(line => line.includes('Unexpected server response: 503')).length, 1);
  link.gateway.emit('resumed', { shardId: 0 });
  link.gateway.emit('closed', { code: 1006, shardId: 0 });
  assert.equal(closedLines(), 2);
  for (const code of [1000, 4000, 4009, 4014, 4200]) link.gateway.emit('closed', { code, shardId: 0 });
  await settle();
  assert.equal(link.gateway.connects, 1);
  assert.deepEqual(link.ended, []);
});

test('a command is acknowledged and answered with its own token, and notifies nobody', { timeout: 10_000 }, async (t) => {
  captureLogs(t);
  const link = connection({
    methods: { status: () => ({ pc: pcState('running', { players: '@everyone', address: null }), booting: false }) }
  });
  await link.start();
  for (const [context, flags] of [[1, 0], [2, 64]]) {
    const interaction = delivered('stato', { context });
    assert.deepEqual(await link.deliver(interaction), [
      {
        call: `POST /interactions/${interaction.id}/${interaction.token}/callback`,
        authorization: undefined,
        body: { type: 5, data: { flags } }
      },
      {
        call: `PATCH /webhooks/${APPLICATION}/${interaction.token}/messages/@original`,
        authorization: undefined,
        body: { content: 'Il PC è acceso. Il server Minecraft è acceso.\n@everyone', allowed_mentions: { parse: [] } }
      }
    ]);
  }
  const refused = delivered('stato', { userId: STRANGER });
  assert.deepEqual(await link.deliver(refused), [{
    call: `POST /interactions/${refused.id}/${refused.token}/callback`,
    authorization: undefined,
    body: { type: 4, data: { content: REFUSAL, allowed_mentions: { parse: [] }, flags: 64 } }
  }]);
});

test('an answer longer than Discord takes is cut', { timeout: 10_000 }, async (t) => {
  captureLogs(t);
  const link = connection({ methods: { status: () => { throw new Error('x'.repeat(3_000)); } } });
  await link.start();
  const [, edit] = await link.deliver(delivered('stato'));
  assert.equal(edit.body.content.length, 2_000);
  assert.ok(edit.body.content.startsWith('Errore inatteso: xxx'));
});

test('an interaction delivered twice is served once, and other events are not served', { timeout: 10_000 }, async (t) => {
  captureLogs(t);
  let shutdowns = 0;
  const link = connection({
    methods: {
      shutdown: () => {
        shutdowns += 1;
        return { outcome: 'already_off' };
      }
    }
  });
  await link.start();
  const interaction = delivered('pc-spegni');
  assert.deepEqual(await link.deliver(interaction, 'MESSAGE_CREATE'), []);
  assert.equal((await link.deliver(interaction)).length, 2);
  assert.deepEqual(await link.deliver(structuredClone(interaction)), []);
  assert.equal(shutdowns, 1);
  await link.deliver(delivered('pc-spegni'));
  assert.equal(shutdowns, 2);
});

test('an interaction Discord no longer takes costs neither the bot\'s token nor a secret in the log', { timeout: 10_000 }, async (t) => {
  const logs = captureLogs(t);
  let shutdowns = 0;
  let late = false;
  const link = connection({
    discord: (call) => {
      if (call.startsWith('PATCH')) return { status: 401, body: { message: 'Invalid Webhook Token', code: 50027 } };
      return late ? { status: 404, body: { message: 'Unknown interaction', code: 10062 } } : undefined;
    },
    methods: {
      shutdown: () => {
        shutdowns += 1;
        return { outcome: 'already_off' };
      }
    }
  });
  await link.start();
  await link.deliver(delivered('pc-spegni'));
  assert.ok(logs.some(line => line.includes('Invalid Webhook Token')), logs.join('\n'));
  late = true;
  await link.deliver(delivered('pc-spegni'));
  await link.deliver(delivered('stato', { userId: STRANGER }));
  assert.equal(logs.filter(line => line.includes('Unknown interaction')).length, 2, logs.join('\n'));
  assert.equal(shutdowns, 1);
  late = false;
  await link.rest.get('/users/@me');
  assert.equal(link.requests.at(-1).authorization, `Bot ${SECRET_TOKEN}`);
  assert.deepEqual(link.ended, []);
  assert.doesNotMatch(logs.join('\n'), new RegExp(`secret|${OWNER}|${STRANGER}`));
});

test('stopping closes the gateway without waiting for ever', { timeout: 10_000 }, async () => {
  const link = connection();
  let closed = 0;
  link.gateway.destroy = () => {
    closed += 1;
    return new Promise(() => {});
  };
  await link.stop();
  assert.equal(closed, 1);
});

/** What is preloaded into a run of the entry point: no connection leaves the process, and `then` runs once it has tried one. */
function offline(then) {
  return `
    import net from 'node:net';
    let tried = false;
    net.Socket.prototype.connect = function connect() {
      process.nextTick(() => this.destroy(new Error('connect refused')));
      if (!tried) setTimeout(() => { ${then} }, 200);
      tried = true;
      return this;
    };
  `;
}

test('the entry point goes on without a network, stops when told and dies of a bug, telling no secret', { timeout: 60_000 }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemix-discord-remote-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const preload = path.join(dir, 'offline.mjs');
  const bug = 'Object.assign(new Error("boom"), { url: "https://example.invalid/secret" })';
  for (const [then, status, line] of [
    ['process.emit("SIGTERM");', 0, 'Stopping (SIGTERM)'],
    ['process.emit("SIGINT");', 0, 'Stopping (SIGINT)'],
    [`Promise.reject(${bug});`, 1, 'unhandledRejection: Error: boom'],
    [`throw ${bug};`, 1, 'uncaughtException: Error: boom']
  ]) {
    fs.writeFileSync(preload, offline(then));
    const entry = path.join(ROOT, 'scripts', 'discord-remote.js');
    const child = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, entry], {
      cwd: dir,
      env: {
        DISCORD_BOT_TOKEN: SECRET_TOKEN,
        DISCORD_OWNER_ID: OWNER,
        MINECRAFT_PC_HOST: '192.0.2.10',
        MINECRAFT_PC_MAC: '00:00:5e:00:53:01',
        MINECRAFT_AGENT_TOKEN: 'secret-agent-token'
      },
      encoding: 'utf8',
      timeout: 30_000
    });
    const output = `${child.stdout}${child.stderr}`;
    assert.equal(child.status, status, output);
    assert.ok(output.includes('Signing in failed: connect refused; trying again in 1s'), output);
    assert.ok(output.includes(line), output);
    assert.doesNotMatch(output, new RegExp(`secret|${OWNER}`));
  }
});

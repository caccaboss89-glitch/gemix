import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const ENV_URL = new URL('../src/config/env.js', import.meta.url).href;
const ROLE_URL = new URL('../src/config/processRole.js', import.meta.url).href;
const PC_AGENT = fileURLToPath(new URL('../scripts/minecraft-pc-agent.js', import.meta.url));
const REMOTE = fileURLToPath(new URL('../scripts/discord-remote.js', import.meta.url));
const REMOTE_URL = new URL('../src/remote/discordRemote.js', import.meta.url).href;
/** The port of a real agent, which may be running on the machine under test. */
const REAL_AGENT_PORT = 25580;

// Every child runs in an empty folder, so dotenv finds no .env, and gets only
// the environment its test spells out.
const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemix-process-role-'));
after(() => fs.rmSync(emptyDir, { recursive: true, force: true }));

/** The fake variables of .github/workflows/ci.yml. */
const BOT_ENV = {
  AI_PROVIDER: 'chatgpt',
  CHATGPT_MODEL: 'gpt-5.6',
  GROK_MODEL: 'grok',
  IMAGE_GEN_MODEL: 'image',
  VIDEO_GEN_MODEL: 'video',
  OPENROUTER_BASE_URL: 'https://openrouter.invalid/api/v1',
  OPENROUTER_API_KEY: 'test',
  MUSIC_MODEL: 'music',
  OPENROUTER_HTTP_REFERER: 'https://gemix.invalid',
  DISCORD_BOT_TOKEN: 'test',
  GUILD_ID: 'test',
  BOT_EMAIL: 'test@example.invalid',
  BOT_PASS: 'test',
  MUSIC_WRAP_PASSWORD: 'test',
  MUSIC_WRAP_URL: 'https://gemix.invalid/wrap',
  MUSIC_STATS_URL: 'https://gemix.invalid/stats',
  GITHUB_TOKEN: 'test',
  GITHUB_REPO: 'example/gemix',
  GEMIX_NOTIFY_URL: 'http://127.0.0.1:9999/notify',
  GEMIX_PUBLIC_ATTACHMENT_BASE_URL: 'https://files.gemix.invalid',
  GEMIX_TEMP_FILE_PORT: '9999'
};
/** What BOT_ENV carries beyond what the chatgpt profile requires. */
const OPTIONAL_KEYS = ['AI_PROVIDER', 'GROK_MODEL', 'IMAGE_GEN_MODEL', 'VIDEO_GEN_MODEL'];
const PC_AGENT_ENV = {
  MINECRAFT_AGENT_TOKEN: 'test-token',
  MINECRAFT_SERVER_SCRIPT: path.join(emptyDir, 'start.bat')
};
const REMOTE_ENV = {
  DISCORD_BOT_TOKEN: 'test-bot-token',
  DISCORD_OWNER_ID: '100000000000000001',
  MINECRAFT_PC_HOST: '192.0.2.10',
  MINECRAFT_PC_MAC: '00:00:5e:00:53:01',
  MINECRAFT_AGENT_TOKEN: 'test-token'
};
const OWNER_ID_RULE = 'DISCORD_OWNER_ID \\(must be a Discord user ID: 17 to 20 digits\\)';
/** Preloaded into a child of the remote: it dies rather than reach the network. */
const NO_NETWORK = `data:text/javascript,${encodeURIComponent(`
  import dns from 'node:dns';
  import net from 'node:net';
  function stop() {
    process.stderr.write('NETWORK CALL');
    process.exit(3);
  }
  net.Socket.prototype.connect = stop;
  dns.lookup = stop;
  dns.promises.lookup = stop;
  globalThis.fetch = stop;
  globalThis.WebSocket = stop;
`)}`;
/** Values of DISCORD_OWNER_ID that are no user ID, each with what of it must never be printed. */
const BAD_OWNER_IDS = [
  ['abcdefghijklmnopqr', ['abcdefghijklmnopqr']],
  ['7777777x7777777777', ['7777777x', 'x7777777777']],
  ['4444444444444444', ['4444444444444444']],
  ['555555555555555555555', ['55555555555555555']],
  ['<@100000000000000009>', ['100000000000000009']],
  ['888888888 999999999', ['888888888', '999999999']]
];

function without(env, key) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => name !== key));
}

function runRemote(env) {
  return runNode(['--import', NO_NETWORK, REMOTE], env);
}

/** Loads the remote's module the way its entry point does. */
function loadRemote(env) {
  return runNode(['--import', NO_NETWORK, '--input-type=module', '--eval',
    `(await import('${ROLE_URL}')).declareProcessRole('remote');
    await import('${REMOTE_URL}');
    console.log('loaded');
    process.exit(0);`], env);
}

function runNode(args, env) {
  return spawnSync(process.execPath, args, { cwd: emptyDir, env, encoding: 'utf8', timeout: 30_000 });
}

function runModule(source, env = {}) {
  return runNode(['--input-type=module', '--eval', source], env);
}

/** Loads env.js the way an entry point does: the role first, when it has one. */
function loadEnv(env, role = null) {
  const declare = role ? `(await import('${ROLE_URL}')).declareProcessRole('${role}');` : '';
  return runModule(`${declare} await import('${ENV_URL}'); console.log('loaded');`, env);
}

function assertLoaded(child) {
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), 'loaded');
}

function assertRefused(child, name, program) {
  assert.equal(child.status, 1, `${name}: ${child.stderr}`);
  assert.equal(child.stdout, '', name);
  assert.match(child.stderr, new RegExp(`Missing required env variables: ${name}\\b`));
  assert.ok(child.stderr.includes(`before starting ${program}.`), child.stderr);
}

async function freePort() {
  const server = net.createServer().listen(0);
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port === REAL_AGENT_PORT ? freePort() : port;
}

test('a process that declares no role needs every variable of the bot', () => {
  assertLoaded(loadEnv(BOT_ENV));
  for (const name of Object.keys(BOT_ENV).filter(key => !OPTIONAL_KEYS.includes(key))) {
    assertRefused(loadEnv(without(BOT_ENV, name)), name, 'GemiX');
  }
});

test('the bot refuses values that are set but unusable', () => {
  const cases = {
    GEMIX_TEMP_FILE_PORT: { GEMIX_TEMP_FILE_PORT: '70000' },
    CLOUDFLARE_AI_API_TOKEN: { CLOUDFLARE_AI_ACCOUNT_ID: 'a,b', CLOUDFLARE_AI_API_TOKEN: 'one' },
    AI_PROVIDER: { AI_PROVIDER: 'unknown' },
    XAI_API_KEY: { AI_PROVIDER: 'xai', XAI_USE_API_KEY: 'true' }
  };
  for (const [name, values] of Object.entries(cases)) {
    assertRefused(loadEnv({ ...BOT_ENV, ...values }), name, 'GemiX');
  }
});

test('the PC agent needs its two variables and nothing of the bot', () => {
  assertLoaded(loadEnv(PC_AGENT_ENV, 'pcAgent'));
  assertLoaded(loadEnv({ ...PC_AGENT_ENV, AI_PROVIDER: 'unknown', GEMIX_TEMP_FILE_PORT: '70000' }, 'pcAgent'));
  for (const name of Object.keys(PC_AGENT_ENV)) {
    assertRefused(loadEnv(without(PC_AGENT_ENV, name), 'pcAgent'), name, 'the Minecraft agent');
  }
});

test('the emergency remote needs its five variables and nothing of the bot', () => {
  assertLoaded(loadEnv(REMOTE_ENV, 'remote'));
  assertLoaded(loadEnv({ ...REMOTE_ENV, AI_PROVIDER: 'unknown', GEMIX_TEMP_FILE_PORT: '70000' }, 'remote'));
  for (const name of Object.keys(REMOTE_ENV)) {
    for (const env of [without(REMOTE_ENV, name), { ...REMOTE_ENV, [name]: '' }, { ...REMOTE_ENV, [name]: '  ' }]) {
      const child = loadEnv(env, 'remote');
      assertRefused(child, name, 'the emergency remote');
      // A variable that is not there is named once, without the rule about its value.
      assert.ok(child.stderr.includes(`Missing required env variables: ${name}.`), child.stderr);
    }
  }
});

test('the emergency remote refuses an owner ID that is not 17 to 20 digits, without printing it', () => {
  for (const [value, secrets] of BAD_OWNER_IDS) {
    const child = loadEnv({ ...REMOTE_ENV, DISCORD_OWNER_ID: value }, 'remote');
    assert.equal(child.status, 1, `${value}: ${child.stderr}`);
    assert.equal(child.stdout, '', value);
    assert.match(child.stderr, new RegExp(`Missing required env variables: ${OWNER_ID_RULE}\\.`), value);
    assert.ok(child.stderr.includes('before starting the emergency remote.'), child.stderr);
    for (const secret of secrets) assert.ok(!child.stderr.includes(secret), child.stderr);
  }
});

test('the owner ID is exported without the spaces around it', () => {
  for (const id of ['10000000000000001', '10000000000000000001']) {
    const child = runModule(`
      (await import('${ROLE_URL}')).declareProcessRole('remote');
      const { default: env } = await import('${ENV_URL}');
      console.log(JSON.stringify([env.DISCORD_OWNER_ID, env.DISCORD_BOT_TOKEN]));
    `, { ...REMOTE_ENV, DISCORD_OWNER_ID: `  ${id} ` });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), [id, REMOTE_ENV.DISCORD_BOT_TOKEN]);
  }
});

test('the owner ID is asked of the emergency remote alone', () => {
  assertLoaded(loadEnv({ ...BOT_ENV, DISCORD_OWNER_ID: 'abc' }));
  assertLoaded(loadEnv({ ...PC_AGENT_ENV, DISCORD_OWNER_ID: 'abc' }, 'pcAgent'));
});

test('a role is declared once, among the known ones, before env.js loads', () => {
  const child = runModule(`
    import assert from 'node:assert/strict';
    import { declareProcessRole } from '${ROLE_URL}';
    assert.throws(() => declareProcessRole('nobody'), /Unknown process role "nobody"/);
    assert.throws(() => declareProcessRole(), /Unknown process role/);
    declareProcessRole('pcAgent');
    declareProcessRole('pcAgent');
    assert.throws(() => declareProcessRole('bot'), /already declared as "pcAgent"/);
    await import('${ENV_URL}');
    assert.throws(() => declareProcessRole('pcAgent'), /before env\\.js is loaded/);
  `, PC_AGENT_ENV);
  assert.equal(child.status, 0, child.stderr);

  const late = runModule(`
    import assert from 'node:assert/strict';
    import '${ENV_URL}';
    import { declareProcessRole } from '${ROLE_URL}';
    assert.throws(() => declareProcessRole('pcAgent'), /before env\\.js is loaded/);
  `, BOT_ENV);
  assert.equal(late.status, 0, late.stderr);
});

test('the PC agent entry point starts on its own variables and refuses a request without the token', { timeout: 30_000 }, async (t) => {
  fs.writeFileSync(PC_AGENT_ENV.MINECRAFT_SERVER_SCRIPT, '');
  const port = await freePort();
  const child = spawn(process.execPath, [PC_AGENT], {
    cwd: emptyDir,
    env: { ...PC_AGENT_ENV, MINECRAFT_AGENT_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const exited = once(child, 'exit');
  // An after hook runs even when the test times out, so the child never outlives it.
  t.after(async () => {
    child.kill();
    await exited;
  });
  let output = '';
  await new Promise((resolve, reject) => {
    const collect = chunk => {
      output += chunk;
      if (output.includes(`Listening on port ${port}`)) resolve();
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`The agent exited with ${code}: ${output}`)));
  });
  const response = await fetch(`http://127.0.0.1:${port}/status`);
  assert.equal(response.status, 401);
  await response.body.cancel();
});

test('the PC agent entry point names the variable it misses', () => {
  for (const name of Object.keys(PC_AGENT_ENV)) {
    assertRefused(runNode([PC_AGENT], without(PC_AGENT_ENV, name)), name, 'the Minecraft agent');
  }
});

test('the emergency remote loads on its own variables', () => {
  const child = loadRemote(REMOTE_ENV);
  assert.equal(child.status, 0, child.stderr);
  assert.ok(child.stdout.includes('loaded'), child.stderr);
  for (const name of Object.keys(REMOTE_ENV)) {
    assertRefused(loadRemote(without(REMOTE_ENV, name)), name, 'the emergency remote');
  }
});

test('the emergency remote entry point stops at a missing or unusable variable, before any network call', () => {
  for (const name of Object.keys(REMOTE_ENV)) {
    const child = runRemote(without(REMOTE_ENV, name));
    assertRefused(child, name, 'the emergency remote');
    assert.ok(!child.stderr.includes('NETWORK CALL'), child.stderr);
  }
  for (const [value, secrets] of BAD_OWNER_IDS) {
    const child = runRemote({ ...REMOTE_ENV, DISCORD_OWNER_ID: value });
    assert.equal(child.status, 1, `${value}: ${child.stderr}`);
    assert.match(child.stderr, new RegExp(OWNER_ID_RULE), value);
    assert.ok(!child.stderr.includes('NETWORK CALL'), child.stderr);
    for (const secret of secrets) assert.ok(!`${child.stdout}${child.stderr}`.includes(secret), value);
  }
});

// test/tool-catalog.test.js
//
// Which tools a conversation holds, which of them wait to be loaded, and the
// executor behind each one, over every platform and caller the bot serves.

import assert from 'node:assert/strict';
import test from 'node:test';
import { getToolsForUser, isDeferredTool, offeredTools } from '../src/ai/tools.js';
import constants from '../src/config/constants.js';
import envConfig from '../src/config/env.js';
import {
  PROFILE,
  TOOL,
  resolveProfile,
  toolUnavailableMessage
} from '../src/config/platformCapabilities.js';
import { _resetActiveProfileForTests } from '../src/ai/providers/providerProfile.js';
import { TOOL_EXECUTORS } from '../src/tools/executors/index.js';
import { loadTools } from '../src/tools/executors/loading.js';
import { MEDIA_TOOL_EXECUTORS } from '../src/tools/executors/media.js';
import { WEB_TOOL_EXECUTORS } from '../src/tools/executors/web.js';

function names(tools) {
  return tools.map(tool => tool.function?.name || tool.type).filter(Boolean);
}

test('an active member holds the workspace, delivery and personal tools on either account', () => {
  for (const [platform, isGroup] of [
    [constants.PLATFORM_WA_DEDICATED, true],
    [constants.PLATFORM_WA_DEDICATED, false],
    [constants.PLATFORM_WA_PERSONAL, false]
  ]) {
    const offered = names(getToolsForUser({ isActiveMember: true, isAdmin: false, platform, isGroup }));

    for (const required of [
      'search_web',
      'read_page',
      'search_image',
      'generate_music',
      'list_files',
      'search_files',
      'read_file',
      'write_file',
      'edit_file',
      'shell',
      'send_email',
      'send_whatsapp_message',
      'schedule_tasks',
      'read_my_tasks',
      'remove_my_tasks',
      'manage_preferences',
      'toggle_release_notify',
      'read_music_stats',
      'read_sent_messages',
      'bug_report'
    ]) {
      assert.ok(offered.includes(required), `${required} should be available on ${platform} (group: ${isGroup})`);
    }
  }
});

test('catalog composition never emits duplicate tool identifiers', () => {
  for (const platform of [
    constants.PLATFORM_WA_DEDICATED,
    constants.PLATFORM_WA_PERSONAL
  ]) {
    const offered = names(getToolsForUser({
      isActiveMember: true,
      isAdmin: true,
      platform,
      isGroup: false
    }));
    assert.equal(new Set(offered).size, offered.length, platform);
  }
});

test('a context without a supported platform throws before any tool is built', () => {
  for (const ctx of [undefined, null, {}, { isGroup: true }, { platform: 'unknown' }]) {
    assert.throws(() => resolveProfile(ctx), TypeError);
    assert.throws(() => getToolsForUser(ctx), /Unsupported platform/);
  }
  assert.throws(() => getToolsForUser({
    platform: 'unknown',
    get isActiveMember() { return assert.fail('the caller was read before the platform was checked'); }
  }), TypeError);

  const { PLATFORM_WA_DEDICATED, PLATFORM_WA_PERSONAL } = constants;
  assert.equal(resolveProfile({ platform: PLATFORM_WA_PERSONAL }), PROFILE.WA_PERSONAL);
  assert.equal(resolveProfile({ platform: PLATFORM_WA_DEDICATED }), PROFILE.WA_DEDICATED_PRIVATE);
  assert.equal(resolveProfile({ platform: PLATFORM_WA_DEDICATED, isGroup: true }), PROFILE.WA_DEDICATED_GROUP);
});

test('every function offered by the complete context matrix has exactly one executor', () => {
  const saved = {
    AI_PROVIDER: envConfig.AI_PROVIDER,
    MINECRAFT_ENABLED: envConfig.MINECRAFT_ENABLED,
    MINECRAFT_PC_HOST: envConfig.MINECRAFT_PC_HOST,
    MINECRAFT_PC_MAC: envConfig.MINECRAFT_PC_MAC,
    MINECRAFT_AGENT_TOKEN: envConfig.MINECRAFT_AGENT_TOKEN
  };
  Object.assign(envConfig, {
    AI_PROVIDER: 'xai',
    MINECRAFT_ENABLED: true,
    MINECRAFT_PC_HOST: '192.0.2.10',
    MINECRAFT_PC_MAC: '00:00:5e:00:53:01',
    MINECRAFT_AGENT_TOKEN: 't'
  });
  _resetActiveProfileForTests();
  try {
    const offered = new Set();
    for (const platform of [
      constants.PLATFORM_WA_DEDICATED,
      constants.PLATFORM_WA_PERSONAL
    ]) {
      for (const isGroup of [false, true]) {
        for (const isActiveMember of [false, true]) {
          for (const isAdmin of [false, true]) {
            for (const isMinecraftPlayer of [false, true]) {
              for (const tool of getToolsForUser({ platform, isGroup, isActiveMember, isAdmin, isMinecraftPlayer })) {
                if (tool.function?.name) offered.add(tool.function.name);
              }
            }
          }
        }
      }
    }

    const actual = [...offered].sort();
    const registered = Object.keys(TOOL_EXECUTORS).sort();
    const declared = Object.values(TOOL).sort();
    assert.deepEqual(registered, actual, 'executor registry drifted from live offered schemas');
    assert.deepEqual(declared, actual, 'capability constants drifted from live offered schemas');
  } finally {
    Object.assign(envConfig, saved);
    _resetActiveProfileForTests();
  }
});

/** Run fn under another provider profile; the Claude one gets a placeholder token where none is set. */
function withProvider(provider, fn) {
  const saved = { AI_PROVIDER: envConfig.AI_PROVIDER, CLAUDE_CODE_OAUTH_TOKEN: envConfig.CLAUDE_CODE_OAUTH_TOKEN };
  envConfig.AI_PROVIDER = provider;
  envConfig.CLAUDE_CODE_OAUTH_TOKEN = saved.CLAUDE_CODE_OAUTH_TOKEN || 'test-token';
  _resetActiveProfileForTests();
  try {
    return fn();
  } finally {
    Object.assign(envConfig, saved);
    _resetActiveProfileForTests();
  }
}

test('a Responses round offers the common tools and load_tools, which names exactly the deferred rest', () => {
  withProvider('xai', () => {
    const tools = getToolsForUser({
      isActiveMember: true,
      isAdmin: false,
      platform: constants.PLATFORM_WA_DEDICATED,
      isGroup: false
    });
    const deferred = names(tools).filter(isDeferredTool);
    const loader = tools.find(tool => tool.function?.name === TOOL.LOAD_TOOLS);
    assert.deepEqual(loader.function.parameters.properties.names.items.enum, deferred);

    const offered = names(offeredTools(tools, new Set()));
    for (const common of ['search_web', 'read_page', 'read_file', 'schedule_tasks', 'read_my_tasks',
      'remove_my_tasks', 'bug_report', 'load_tools']) {
      assert.ok(offered.includes(common), `${common} should be offered up front`);
    }
    for (const name of deferred) assert.equal(offered.includes(name), false, `${name} should wait to be loaded`);

    const afterLoad = names(offeredTools(tools, new Set(['shell', 'send_email'])));
    assert.ok(afterLoad.includes('shell') && afterLoad.includes('send_email'));
    assert.equal(afterLoad.includes('write_file'), false);
  });
});

test('the Claude runtime defers the same tools without a load_tools of its own', () => {
  withProvider('claude', () => {
    const offered = names(getToolsForUser({
      isActiveMember: true,
      isAdmin: true,
      platform: constants.PLATFORM_WA_DEDICATED,
      isGroup: false
    }));
    assert.equal(offered.includes(TOOL.LOAD_TOOLS), false);
    assert.ok(offered.some(isDeferredTool));
  });
});

test('load_tools adds each requested tool to the turn once', () => {
  const userCtx = { loadedTools: new Set(['shell']) };
  const result = loadTools({ args: { names: ['shell', 'write_file', 'write_file'] }, userCtx });
  assert.deepEqual(result.loaded, ['shell', 'write_file']);
  assert.equal(result.success, true);
  assert.deepEqual([...userCtx.loadedTools], ['shell', 'write_file']);
});

test('a refusal names the missing privilege only for the tools reserved to active members', () => {
  for (const name of [TOOL.SEND_WHATSAPP, TOOL.SEND_EMAIL, TOOL.READ_MUSIC_STATS, TOOL.READ_SENT_MESSAGES]) {
    assert.equal(
      toolUnavailableMessage(name, { isActiveMember: false }),
      `"${name}" is only available to active members.`
    );
    assert.equal(
      toolUnavailableMessage(name, { isActiveMember: true }),
      `Tool "${name}" is not available in the current context.`
    );
  }
  assert.equal(
    toolUnavailableMessage(TOOL.PC_POWER, { isActiveMember: false }),
    'Tool "pc_power" is not available in the current context.'
  );
});

test('media and web executor domains do not contain misplaced tools', () => {
  assert.deepEqual(Object.keys(WEB_TOOL_EXECUTORS).sort(), [
    'read_page',
    'search_image',
    'search_web'
  ]);
  assert.deepEqual(Object.keys(MEDIA_TOOL_EXECUTORS).sort(), [
    'generate_image',
    'generate_music',
    'generate_video',
    'read_music_stats'
  ]);
});

test('workspace tools document line-cap recovery and shell working-directory path semantics', () => {
  const tools = getToolsForUser({
    isActiveMember: true,
    isAdmin: true,
    platform: constants.PLATFORM_WA_DEDICATED,
    isGroup: false
  });
  const readFile = tools.find(tool => tool.function?.name === 'read_file').function;
  const shell = tools.find(tool => tool.function?.name === 'shell').function;

  assert.match(readFile.description, /single line over the output cap/);
  assert.match(readFile.description, /byte-slice it with shell/);
  assert.match(shell.parameters.properties.command.description, /Without workingDir it runs at `\/`/);
  assert.match(shell.parameters.properties.command.description, /relative operands start there/);
  assert.match(shell.parameters.properties.workingDir.description, /use an absolute \/workspace/);
});

test('the workspace schemas describe the skill library as readable, never as a write target', () => {
  const workspaceNames = new Set(['list_files', 'search_files', 'read_file', 'write_file', 'edit_file', 'shell']);
  const descriptions = getToolsForUser({
    isActiveMember: true,
    isAdmin: true,
    platform: constants.PLATFORM_WA_DEDICATED,
    isGroup: false
  })
    .filter(tool => workspaceNames.has(tool.function?.name))
    .flatMap(tool => [
      tool.function.description,
      ...Object.values(tool.function.parameters?.properties || {}).map(p => p.description)
    ])
    .filter(Boolean)
    .join('\n');

  assert.match(descriptions, /"skills\/<name>\/<file>" for the skill library/);
  // workspace/ is the only root offered for writing.
  assert.match(descriptions, /under workspace\/, the one root you can write in/);
  assert.match(descriptions, /from attachments\/ or skills\/, copy it into workspace\//);
  assert.equal(/workspace\/ or skills\//.test(descriptions), false, descriptions);
});

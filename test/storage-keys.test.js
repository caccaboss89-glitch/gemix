// test/storage-keys.test.js
//
// The keys and folders a WhatsApp conversation's data is saved under: history,
// settings, reminders, workspace and attachments. They are the only link between
// a person and what is already stored for them, so every expected value is
// written out literally: a different string is a lost memory.
//
// Every id here is invented (999 is not a country code), so none of them can be
// on a member or player list, with or without src/data.

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import constants from '../src/config/constants.js';
import { generatePromptCacheKey } from '../src/utils/promptCacheKey.js';
import { getGroupTaskFileId, identifyUser } from '../src/utils/userIdentifier.js';
import {
  getUserRoot,
  resolvePersonalChatStorageId,
  resolveSettingsFileId,
  resolveStorageId
} from '../src/utils/userPaths.js';
import {
  getAttachmentsPath,
  getWorkspaceMetaDir,
  getWorkspacePath,
  resolveChatWorkspaceId,
  resolveWorkspaceId,
  workspaceIdToSlug
} from '../src/utils/workspaceId.js';

const { PLATFORM_WA_DEDICATED, PLATFORM_WA_PERSONAL } = constants;

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** A path under the data root, with forward slashes on every OS. */
function inData(absolutePath) {
  if (absolutePath === null) return null;
  return path.relative(constants.DATA_DIR, absolutePath).split(path.sep).join('/');
}

// One case per shape of conversation the two accounts hand to a turn. `ctx`
// carries the identifying fields of the handler context each platform builds;
// `historyUserId` is the id its history builder is called with.
const CASES = [
  {
    name: 'dedicated private chat',
    ctx: {
      platform: PLATFORM_WA_DEDICATED,
      isGroup: false,
      groupId: null,
      chatId: '999000000001@c.us',
      userId: '999000000001@c.us',
      waJid: '999000000001@c.us'
    },
    historyUserId: '999000000001@c.us',
    taskFileId: 'wa_999000000001',
    storageId: '999000000001@c.us',
    settingsFileId: 'memory_wa_999000000001',
    workspaceId: 'user:999000000001@c.us',
    slug: 'user_999000000001_at_c.us',
    promptCacheKey: 'wa_priv_999000000001_c.us'
  },
  {
    name: 'dedicated private chat addressed by @lid',
    ctx: {
      platform: PLATFORM_WA_DEDICATED,
      isGroup: false,
      groupId: null,
      chatId: '999000000000111@lid',
      userId: '999000000001@c.us',
      waJid: '999000000001@c.us'
    },
    historyUserId: '999000000001@c.us',
    taskFileId: 'wa_999000000001',
    storageId: '999000000001@c.us',
    settingsFileId: 'memory_wa_999000000001',
    workspaceId: 'user:999000000001@c.us',
    slug: 'user_999000000001_at_c.us',
    promptCacheKey: 'wa_priv_999000000001_c.us'
  },
  {
    name: 'dedicated group, participant addressed by @lid',
    ctx: {
      platform: PLATFORM_WA_DEDICATED,
      isGroup: true,
      groupId: '120363999000000001@g.us',
      chatId: '120363999000000001@g.us',
      userId: '999000000000222@lid',
      waJid: '999000000002@c.us'
    },
    historyUserId: '120363999000000001@g.us',
    taskFileId: 'wa_999000000002',
    storageId: '120363999000000001@g.us',
    settingsFileId: 'memory_group_120363999000000001',
    workspaceId: 'group:120363999000000001@g.us',
    slug: 'group_120363999000000001_at_g.us',
    promptCacheKey: 'wa_group_120363999000000001_g.us'
  },
  {
    name: 'dedicated group with a creator-timestamp id, participant addressed by number',
    ctx: {
      platform: PLATFORM_WA_DEDICATED,
      isGroup: true,
      groupId: '999000000009-1600000000@g.us',
      chatId: '999000000009-1600000000@g.us',
      userId: '999000000002@c.us',
      waJid: '999000000002@c.us'
    },
    historyUserId: '999000000009-1600000000@g.us',
    taskFileId: 'wa_999000000002',
    storageId: '999000000009-1600000000@g.us',
    settingsFileId: 'memory_group_999000000009-1600000000',
    workspaceId: 'group:999000000009-1600000000@g.us',
    slug: 'group_999000000009-1600000000_at_g.us',
    promptCacheKey: 'wa_group_999000000009-1600000000_g.us'
  },
  {
    name: 'personal chat, the other person writing',
    ctx: {
      platform: PLATFORM_WA_PERSONAL,
      isGroup: false,
      groupId: null,
      chatId: '999000000003@c.us',
      userId: '999000000003@c.us',
      waJid: '999000000003@c.us'
    },
    historyUserId: 'personal_999000000003@c.us',
    taskFileId: 'wa_999000000003',
    storageId: 'personal_999000000003@c.us',
    settingsFileId: 'memory_personal_999000000003@c.us',
    workspaceId: 'group:personal:999000000003@c.us',
    slug: 'group_personal_999000000003_at_c.us',
    promptCacheKey: 'wa_personal_personal_999000000003_c.us'
  },
  {
    name: 'personal chat, the account owner writing',
    ctx: {
      platform: PLATFORM_WA_PERSONAL,
      isGroup: false,
      groupId: null,
      chatId: '999000000003@c.us',
      userId: '999000000004@c.us',
      waJid: '999000000004@c.us'
    },
    historyUserId: 'personal_999000000003@c.us',
    taskFileId: 'wa_999000000004',
    storageId: 'personal_999000000003@c.us',
    settingsFileId: 'memory_personal_999000000003@c.us',
    workspaceId: 'group:personal:999000000003@c.us',
    slug: 'group_personal_999000000003_at_c.us',
    promptCacheKey: 'wa_personal_personal_999000000003_c.us'
  },
  {
    name: 'personal chat addressed by @lid',
    ctx: {
      platform: PLATFORM_WA_PERSONAL,
      isGroup: false,
      groupId: null,
      chatId: '999000000000333@lid',
      userId: '999000000003@c.us',
      waJid: '999000000003@c.us'
    },
    historyUserId: 'personal_999000000000333@lid',
    taskFileId: 'wa_999000000003',
    storageId: 'personal_999000000000333@lid',
    settingsFileId: 'memory_personal_999000000000333@lid',
    workspaceId: 'group:personal:999000000000333@lid',
    slug: 'group_personal_999000000000333_at_lid',
    promptCacheKey: 'wa_personal_personal_999000000000333_lid'
  }
];

test('the data root is src/data', () => {
  assert.equal(path.relative(REPO_ROOT, constants.DATA_DIR).split(path.sep).join('/'), 'src/data');
});

for (const expected of CASES) {
  test(`saved-data keys: ${expected.name}`, () => {
    const { ctx } = expected;
    const identity = identifyUser({ platform: ctx.platform, userId: ctx.waJid });
    assert.equal(identity.taskFileId, expected.taskFileId);

    // The privacy wipe builds its own context, without userId: it has to reach
    // the same data a turn writes.
    const wipeCtx = {
      platform: ctx.platform,
      isGroup: ctx.isGroup,
      groupId: ctx.groupId,
      chatId: ctx.chatId,
      waJid: ctx.waJid
    };

    for (const context of [ctx, wipeCtx]) {
      assert.equal(resolveStorageId(context), expected.storageId);
      assert.equal(inData(getUserRoot(context)), `users/${expected.storageId}`);
      assert.equal(resolveSettingsFileId(context, identity), expected.settingsFileId);
      assert.equal(resolveWorkspaceId(context), expected.workspaceId);
      assert.equal(generatePromptCacheKey(context), expected.promptCacheKey);
    }

    const chat = { id: { _serialized: ctx.chatId }, isGroup: ctx.isGroup };
    assert.equal(resolveChatWorkspaceId(ctx.platform, chat, expected.historyUserId), expected.workspaceId);

    assert.equal(workspaceIdToSlug(expected.workspaceId), expected.slug);
    assert.equal(inData(getWorkspacePath(expected.workspaceId)), `users/${expected.slug}/build_workspace`);
    assert.equal(inData(getAttachmentsPath(expected.workspaceId)), `users/${expected.slug}/attachments`);
    assert.equal(inData(getWorkspaceMetaDir(expected.workspaceId)), `users/${expected.slug}`);
  });
}

test('the history id of a personal chat is the chat id behind a fixed prefix', () => {
  assert.equal(resolvePersonalChatStorageId('999000000003@c.us'), 'personal_999000000003@c.us');
  assert.equal(resolvePersonalChatStorageId('999000000000333@lid'), 'personal_999000000000333@lid');
  assert.equal(resolvePersonalChatStorageId(null), null);
  assert.equal(resolvePersonalChatStorageId(''), null);
});

test('a caller id gives the same reminder file with or without @c.us, and keeps @lid', () => {
  for (const platform of [PLATFORM_WA_DEDICATED, PLATFORM_WA_PERSONAL]) {
    assert.equal(identifyUser({ platform, userId: '999000000001@c.us' }).taskFileId, 'wa_999000000001');
    assert.equal(identifyUser({ platform, userId: '999000000001' }).taskFileId, 'wa_999000000001');
    assert.equal(identifyUser({ platform, userId: '999000000000111@lid' }).taskFileId, 'wa_999000000000111@lid');
  }
});

test('a group reminder file is named after the group id without its domain', () => {
  assert.equal(getGroupTaskFileId('120363999000000001@g.us'), 'group_120363999000000001');
  assert.equal(getGroupTaskFileId('999000000009-1600000000@g.us'), 'group_999000000009-1600000000');
});

test('a missing context or id resolves to nothing rather than to a shared key', () => {
  const incomplete = [
    null,
    { platform: PLATFORM_WA_DEDICATED, isGroup: false, chatId: '999000000001@c.us' },
    { platform: PLATFORM_WA_DEDICATED, isGroup: true, groupId: null, waJid: '999000000001@c.us' }
  ];
  for (const ctx of incomplete) {
    assert.equal(resolveStorageId(ctx), null);
    assert.equal(getUserRoot(ctx), null);
    assert.equal(resolveWorkspaceId(ctx), null);
    assert.equal(generatePromptCacheKey(ctx), null);
  }
});

test('a personal context without a chat id has no workspace and falls back to the caller', () => {
  const ctx = { platform: PLATFORM_WA_PERSONAL, isGroup: false, chatId: null, waJid: '999000000003@c.us' };
  assert.equal(resolveStorageId(ctx), '999000000003@c.us');
  assert.equal(inData(getUserRoot(ctx)), 'users/999000000003@c.us');
  assert.equal(resolveSettingsFileId(ctx, { taskFileId: 'wa_999000000003' }), 'memory_wa_999000000003');
  assert.equal(resolveWorkspaceId(ctx), null);
  assert.equal(generatePromptCacheKey(ctx), 'wa_personal_999000000003_c.us');
});

test('the history builder workspace of a chat without its ids', () => {
  assert.equal(
    resolveChatWorkspaceId(PLATFORM_WA_DEDICATED, { id: '120363999000000001@g.us', isGroup: true }, null),
    'group:120363999000000001@g.us'
  );
  assert.equal(
    resolveChatWorkspaceId(PLATFORM_WA_DEDICATED, null, '999000000001@c.us'),
    'user:999000000001@c.us'
  );
  assert.equal(resolveChatWorkspaceId(PLATFORM_WA_DEDICATED, null, null), null);
  assert.equal(resolveChatWorkspaceId(PLATFORM_WA_PERSONAL, null, 'personal_999000000003@c.us'), null);
});

test('a long id is cut to a bounded folder name and cache key', () => {
  // 63 characters is the longest folder name kept whole.
  assert.equal(workspaceIdToSlug(`user:${'9'.repeat(58)}`), `user_${'9'.repeat(58)}`);
  assert.equal(workspaceIdToSlug(`user:${'9'.repeat(59)}`), `user_${'9'.repeat(45)}-8ec6b1d32220`);
  assert.equal(
    workspaceIdToSlug(`user:${'9'.repeat(70)}@c.us`),
    `user_${'9'.repeat(45)}-0f4eec08e207`
  );
  assert.equal(
    generatePromptCacheKey({ platform: PLATFORM_WA_DEDICATED, isGroup: false, waJid: '9'.repeat(130) }),
    `wa_priv_${'9'.repeat(120)}`
  );
});

test('something that is not a workspace id has no folder', () => {
  for (const value of [null, undefined, '', '999000000001@c.us']) {
    assert.equal(workspaceIdToSlug(value), null);
    assert.equal(getWorkspacePath(value), null);
    assert.equal(getAttachmentsPath(value), null);
    assert.equal(getWorkspaceMetaDir(value), null);
  }
});

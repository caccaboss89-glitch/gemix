// scripts/prompt-dumps/cases.js
//
// The prompt-dump corpus: one entry per platform / membership / runtime-state
// combination whose prompt we want on disk and under validation.
//
// Every case is a plain handler-shaped ctx. Cases without explicit `settings`
// render the program defaults, like a fresh chat. A case may also carry a
// `deployment`, which renders it as a different provider profile. The corpus
// baseline is a generic provider; explicit xAI cases cover its isolated
// replacement block and native tools, and explicit Claude cases the Claude
// Agent runtime, independently of whichever provider the developer's .env
// selects.

import constants from '../../src/config/constants.js';
import { ADMIN_NAME } from '../../src/config/members.js';

const { PLATFORM_WA_PERSONAL, PLATFORM_WA_DEDICATED } = constants;
const ADMIN_FIRST_NAME = (ADMIN_NAME || 'Test Admin').split(/\s+/)[0];

const ACTIVE = {
  isActiveMember: true,
  isAdmin: true,
  member: { name: ADMIN_NAME, wa: 'admin@c.us', email: 'a@test.it', admin: true },
  taskFileId: 'member_test_admin'
};
const ACTIVE_NON_ADMIN = {
  isActiveMember: true,
  isAdmin: false,
  member: { name: 'Member User', wa: 'member@c.us', email: 'm@test.it' },
  taskFileId: 'member_test_member'
};
const NON_ACTIVE = {
  isActiveMember: false,
  isAdmin: false,
  member: null,
  taskFileId: 'wa_3999999999'
};
const NON_ACTIVE_PLAYER = {
  ...NON_ACTIVE,
  isMinecraftPlayer: true,
  taskFileId: 'wa_3999999998'
};

/** Stable, non-sensitive roster used by the offline prompt corpus. */
const MOCK_ACTIVE_MEMBERS = [
  {
    name: ADMIN_NAME,
    nicks: ['test-admin'],
    email: 'admin@example.invalid',
    wa: '390000000001@c.us',
    admin: true
  },
  {
    name: 'Member User',
    nicks: ['test-member'],
    email: 'member@example.invalid',
    wa: '390000000002@c.us'
  },
  {
    name: 'Other User',
    nicks: ['test-other'],
    email: 'other@example.invalid',
    wa: '390000000003@c.us'
  }
];

/** Sample roster for group prompt dumps (mirrors waParticipants.js formatting). */
const MOCK_GROUP_PARTICIPANTS = [
  { number: '393331234567', name: 'Alice', isGemix: false, isAdmin: false },
  { number: '393339876543', name: 'Bob', isGemix: false, isAdmin: false },
  { number: '390000000001', name: ADMIN_FIRST_NAME, isGemix: false, isAdmin: true },
  { number: '393330000001', name: 'GemiX', isGemix: true, isAdmin: false }
];

/** A successful, known-empty start-of-turn workspace snapshot. */
const EMPTY_WORKSPACE = Object.freeze({
  state: 'ready',
  total: 0,
  files: Object.freeze([]),
  dirs: Object.freeze([]),
  more: false
});

const CASES = {
  1: {
    label: 'WA personal — admin/active, baseline',
    ctx: {
      platform: PLATFORM_WA_PERSONAL,
      isGroup: false,
      chatId: 'personal_chat@test',
      userName: ADMIN_NAME,
      userIdentity: ACTIVE,
      userWorkspace: EMPTY_WORKSPACE
    }
  },
  2: {
    label: 'WA personal — non-active caller',
    ctx: {
      platform: PLATFORM_WA_PERSONAL,
      isGroup: false,
      chatId: 'personal_chat@test',
      userName: 'Guest User',
      userIdentity: NON_ACTIVE,
      userWorkspace: EMPTY_WORKSPACE
    }
  },
  3: {
    label: 'WA personal — non-admin active caller (roster names only)',
    ctx: {
      platform: PLATFORM_WA_PERSONAL,
      isGroup: false,
      chatId: 'personal_chat@test',
      userName: 'Member User',
      userIdentity: ACTIVE_NON_ADMIN,
      userWorkspace: EMPTY_WORKSPACE
    }
  },
  4: {
    label: 'WA personal — custom shared settings (memory + language)',
    ctx: {
      platform: PLATFORM_WA_PERSONAL,
      isGroup: false,
      chatId: 'personal_chat@test',
      userName: ADMIN_NAME,
      userIdentity: ACTIVE,
      settings: {
        language: 'es-ES',
        memory: 'Rispondi sempre in spagnolo per test.',
        updatedAt: '2026-07-20T10:00:00+02:00'
      },
      userWorkspace: EMPTY_WORKSPACE
    }
  },
  5: {
    label: 'WA personal — workspace files listed',
    ctx: {
      platform: PLATFORM_WA_PERSONAL,
      isGroup: false,
      chatId: 'personal_chat@test',
      userName: ADMIN_NAME,
      userIdentity: ACTIVE,
      userWorkspace: {
        state: 'ready',
        total: 2,
        files: [{ relPath: 'out/report.pdf' }, { relPath: 'chart.png' }],
        dirs: [],
        more: false
      }
    }
  },
  6: {
    label: 'WA dedicated private — xAI active',
    deployment: { provider: 'xai', cloudflare: true },
    ctx: {
      platform: PLATFORM_WA_DEDICATED,
      isGroup: false,
      chatId: 'wa_priv@test',
      userName: ADMIN_NAME,
      userIdentity: ACTIVE,
      userWorkspace: EMPTY_WORKSPACE
    }
  },
  7: {
    label: 'WA dedicated private — non-active',
    ctx: {
      platform: PLATFORM_WA_DEDICATED,
      isGroup: false,
      chatId: 'wa_priv@test',
      userName: 'Guest',
      userIdentity: NON_ACTIVE,
      userWorkspace: EMPTY_WORKSPACE
    }
  },
  8: {
    label: 'WA dedicated private — xAI custom user settings (voice + effort + memory)',
    deployment: { provider: 'xai', cloudflare: true },
    ctx: {
      platform: PLATFORM_WA_DEDICATED,
      isGroup: false,
      chatId: 'wa_priv@test',
      userName: ADMIN_NAME,
      userIdentity: ACTIVE,
      settings: {
        voice: 'female',
        effort: 'low',
        memory: 'Preferisci risposte brevi.',
        updatedAt: '2026-07-24T18:30:00+02:00'
      },
      userWorkspace: EMPTY_WORKSPACE
    }
  },
  9: {
    label: 'WA dedicated group — xAI active',
    deployment: { provider: 'xai', cloudflare: true },
    ctx: {
      platform: PLATFORM_WA_DEDICATED,
      isGroup: true,
      groupId: 'grp@test.g.us',
      groupName: 'Test Group',
      chatId: 'grp@test.g.us',
      userName: ADMIN_NAME,
      userIdentity: ACTIVE,
      userWorkspace: EMPTY_WORKSPACE,
      groupParticipants: MOCK_GROUP_PARTICIPANTS
    }
  },
  10: {
    label: 'WA dedicated group — non-active',
    ctx: {
      platform: PLATFORM_WA_DEDICATED,
      isGroup: true,
      groupId: 'grp@test.g.us',
      groupName: 'Test Group',
      chatId: 'grp@test.g.us',
      userName: 'Guest',
      userIdentity: NON_ACTIVE,
      userWorkspace: EMPTY_WORKSPACE,
      groupParticipants: MOCK_GROUP_PARTICIPANTS
    }
  },
  11: {
    label: 'WA dedicated group — non-admin active (roster names only)',
    ctx: {
      platform: PLATFORM_WA_DEDICATED,
      isGroup: true,
      groupId: 'grp@test.g.us',
      groupName: 'Test Group',
      chatId: 'grp@test.g.us',
      userName: 'Member User',
      userIdentity: ACTIVE_NON_ADMIN,
      userWorkspace: EMPTY_WORKSPACE,
      groupParticipants: MOCK_GROUP_PARTICIPANTS
    }
  },
  12: {
    label: 'WA dedicated private — non-admin active (media quota, no phone field)',
    ctx: {
      platform: PLATFORM_WA_DEDICATED,
      isGroup: false,
      chatId: 'wa_priv@test',
      userName: 'Member User',
      userIdentity: ACTIVE_NON_ADMIN,
      userWorkspace: EMPTY_WORKSPACE
    }
  },
  13: {
    label: 'WA dedicated private — custom settings older than a month (renewal notice due)',
    ctx: {
      platform: PLATFORM_WA_DEDICATED,
      isGroup: false,
      chatId: 'wa_priv@test',
      userName: ADMIN_NAME,
      userIdentity: ACTIVE,
      settings: {
        voice: 'female',
        memory: 'Sto pianificando il piano di allenamento del mese.',
        updatedAt: '2026-06-01T09:00:00+02:00',
        reviewedAt: '2026-06-01T09:00:00+02:00'
      },
      settingsReviewDue: true,
      userWorkspace: EMPTY_WORKSPACE
    }
  },
  14: {
    label: 'WA dedicated private — generic provider (baseline media backends)',
    // Same chat as xAI case 6, on a provider with no X search and no video service:
    // those tools are absent rather than present-and-failing, and generate_image
    // shows the Cloudflare schema instead of the Grok Imagine one.
    deployment: { provider: 'chatgpt', cloudflare: true },
    ctx: {
      platform: PLATFORM_WA_DEDICATED,
      isGroup: false,
      chatId: 'wa_priv@test',
      userName: ADMIN_NAME,
      userIdentity: ACTIVE,
      userWorkspace: EMPTY_WORKSPACE
    }
  },
  // The Claude subscription runs the same chat as cases 6 and 14 on the Claude
  // Agent runtime: the baseline provider block plus its reply-channel and history
  // lines, the conversation as one user message, the tools over MCP.
  15: {
    label: 'WA dedicated private — Claude subscription (Claude Agent runtime)',
    deployment: { provider: 'claude', cloudflare: true },
    ctx: {
      platform: PLATFORM_WA_DEDICATED,
      isGroup: false,
      chatId: 'wa_priv@test',
      userName: ADMIN_NAME,
      userIdentity: ACTIVE,
      userWorkspace: EMPTY_WORKSPACE
    }
  },
  // A listed Minecraft player who is not an active member: the server tools
  // follow the player list, not membership, and stay deferred.
  16: {
    label: 'WA dedicated group — non-active Minecraft player',
    ctx: {
      platform: PLATFORM_WA_DEDICATED,
      isGroup: true,
      groupId: 'grp@test.g.us',
      groupName: 'Test Group',
      chatId: 'grp@test.g.us',
      userName: 'Player User',
      userIdentity: NON_ACTIVE_PLAYER,
      userWorkspace: EMPTY_WORKSPACE,
      groupParticipants: MOCK_GROUP_PARTICIPANTS
    }
  },
  // The admin on the player list: the server tools point to pc_power, which
  // the admin holds whether listed or not (case 1).
  17: {
    label: 'WA dedicated private — admin Minecraft player',
    ctx: {
      platform: PLATFORM_WA_DEDICATED,
      isGroup: false,
      chatId: 'wa_priv@test',
      userName: ADMIN_NAME,
      userIdentity: { ...ACTIVE, isMinecraftPlayer: true },
      userWorkspace: EMPTY_WORKSPACE
    }
  }
};

export { CASES, MOCK_ACTIVE_MEMBERS };

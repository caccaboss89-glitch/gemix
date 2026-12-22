// src/config/env.js
//
// Single source of truth for all environment-derived configuration.
// Loads .env once, validates the vars the running program requires (fail-fast),
// exports plain values.
// Never access process.env directly anywhere else in the codebase.

import 'dotenv/config';
import { normalizeHttpBaseUrl } from '../utils/httpUrl.js';
import { processRole } from './processRole.js';

const toBool = (val, defaultVal) => (val ? /^(1|true|yes|on)$/i.test(val) : defaultVal);
// Comma-separated list, e.g. a pool of interchangeable API keys.
const toList = (val) => String(val || '').split(',').map(item => item.trim()).filter(Boolean);
const toIntInRange = (val, min, max, defaultVal) => {
  const n = Number(val);
  return Number.isInteger(n) && n >= min && n <= max ? n : defaultVal;
};

const XAI_USE_API_KEY = toBool(process.env.XAI_USE_API_KEY, false);
const GEMIX_TEMP_FILE_PORT = toIntInRange(process.env.GEMIX_TEMP_FILE_PORT, 1, 65535, 0);
const DISCORD_OWNER_ID = (process.env.DISCORD_OWNER_ID || '').trim();
// The port written in GEMIX_NOTIFY_URL, 9999 when there is none to read.
const INTERNAL_SERVER_PORT = (() => {
  try {
    const { port } = new URL(process.env.GEMIX_NOTIFY_URL);
    return port ? Number(port) : 9999;
  } catch {
    return 9999;
  }
})();
const SEARCH_IMAGE_BASE_URL = normalizeHttpBaseUrl(
  process.env.SEARCH_IMAGE_BASE_URL || 'http://127.0.0.1:8888'
) || '';
const AGENT_SEARCH_BASE_URL = normalizeHttpBaseUrl(
  process.env.AGENT_SEARCH_BASE_URL || 'http://127.0.0.1:3939'
) || '';

// A Workers AI account is a pair: the id goes in the request URL, the token in
// the Authorization header. The two lists are zipped positionally, so the nth
// id belongs to the nth token; a length mismatch would silently pair the wrong
// halves, and is refused below instead.
const CLOUDFLARE_AI_ACCOUNT_IDS = toList(process.env.CLOUDFLARE_AI_ACCOUNT_ID);
const CLOUDFLARE_AI_API_TOKENS = toList(process.env.CLOUDFLARE_AI_API_TOKEN);
const CLOUDFLARE_AI_ACCOUNTS = CLOUDFLARE_AI_ACCOUNT_IDS.map((accountId, i) => ({
  accountId,
  apiToken: CLOUDFLARE_AI_API_TOKENS[i]
})).filter((account) => account.apiToken);

// The only host variables a spawned process may inherit: what the OS needs to
// find binaries, a home and a temp directory (the Windows names included). The
// spawner adds its own settings on top, so a secret in this process's
// environment can never reach a child by accident.
const SUBPROCESS_BASE_ENV = Object.freeze(Object.fromEntries(
  ['PATH', 'HOME', 'LANG', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE']
    .filter((key) => process.env[key])
    .map((key) => [key, process.env[key]])
));

const isUnset = (key) => !process.env[key] || !process.env[key].trim();

// What the bot needs in .env (no || null in exports).
const REQUIRED = [
  'OPENROUTER_BASE_URL',
  'OPENROUTER_API_KEY',
  'MUSIC_MODEL',
  'OPENROUTER_HTTP_REFERER',
  'BOT_EMAIL',
  'BOT_PASS',
  'MUSIC_WRAP_PASSWORD',
  'MUSIC_WRAP_URL',
  'MUSIC_STATS_URL',
  'GITHUB_TOKEN',
  'GITHUB_REPO',
  'GEMIX_NOTIFY_URL',
  'GEMIX_PUBLIC_ATTACHMENT_BASE_URL',
  'GEMIX_TEMP_FILE_PORT'
];

function checkTempFilePort() {
  if (isUnset('GEMIX_TEMP_FILE_PORT') || GEMIX_TEMP_FILE_PORT) return [];
  return ['GEMIX_TEMP_FILE_PORT (must be a port number between 1 and 65535)'];
}

function checkOwnerId() {
  if (isUnset('DISCORD_OWNER_ID') || /^\d{17,20}$/.test(DISCORD_OWNER_ID)) return [];
  return ['DISCORD_OWNER_ID (must be a Discord user ID: 17 to 20 digits)'];
}

function checkCloudflarePairs() {
  if (CLOUDFLARE_AI_ACCOUNT_IDS.length === CLOUDFLARE_AI_API_TOKENS.length) return [];
  return [`CLOUDFLARE_AI_API_TOKEN (${CLOUDFLARE_AI_ACCOUNT_IDS.length} account ids but `
    + `${CLOUDFLARE_AI_API_TOKENS.length} tokens; list one token per account, in the same order)`];
}

// Per-profile requirements: only the selected AI_PROVIDER's settings are
// mandatory, so a deployment never has to fill in credentials it does not use.
const AI_PROVIDER = (process.env.AI_PROVIDER || 'xai').trim().toLowerCase();
const PROFILE_REQUIRED = {
  xai: [
    'GROK_MODEL',
    'IMAGE_GEN_MODEL',
    'VIDEO_GEN_MODEL',
    ...(XAI_USE_API_KEY ? ['XAI_API_KEY'] : [])
  ],
  chatgpt: ['CHATGPT_MODEL'],
  claude: ['CLAUDE_CODE_OAUTH_TOKEN'],
  openrouter: ['OPENROUTER_MAIN_MODEL'],
  custom: ['CUSTOM_RESPONSES_BASE_URL', 'CUSTOM_RESPONSES_API_KEY', 'CUSTOM_RESPONSES_MODEL']
};

function checkAiProfile() {
  if (!(AI_PROVIDER in PROFILE_REQUIRED)) {
    return [`AI_PROVIDER (unknown value "${AI_PROVIDER}"; allowed: ${Object.keys(PROFILE_REQUIRED).join(', ')})`];
  }
  return PROFILE_REQUIRED[AI_PROVIDER].filter(isUnset).map((key) =>
    `${key} (required when AI_PROVIDER=${AI_PROVIDER}${key === 'XAI_API_KEY' ? ' and XAI_USE_API_KEY=true' : ''})`);
}

// What each program needs before it may start, by its role (processRole.js):
// the variables that must be set, and the checks on how values fit together,
// each returning the problems it finds.
const ROLE_REQUIREMENTS = {
  bot: {
    program: 'GemiX',
    required: REQUIRED,
    checks: [checkTempFilePort, checkCloudflarePairs, checkAiProfile]
  },
  pcAgent: {
    program: 'the Minecraft agent',
    required: ['MINECRAFT_AGENT_TOKEN', 'MINECRAFT_SERVER_SCRIPT'],
    checks: []
  },
  remote: {
    program: 'the emergency remote',
    required: [
      'DISCORD_BOT_TOKEN',
      'DISCORD_OWNER_ID',
      'MINECRAFT_PC_HOST',
      'MINECRAFT_PC_MAC',
      'MINECRAFT_AGENT_TOKEN'
    ],
    checks: [checkOwnerId]
  }
};
const { program, required, checks } = ROLE_REQUIREMENTS[processRole()];
const missing = [...required.filter(isUnset), ...checks.flatMap((check) => check())];
if (missing.length > 0) {

  console.error(`\n❌ Missing required env variables: ${missing.join(', ')}.\n   Define them in .env before starting ${program}.\n`);
  process.exit(1);
}

export default {
  // Which provider profile drives the main brain (ai/providers/providerProfile.js).
  // The profile composes transport + credentials + feature bindings; it never
  // decides what GemiX itself can do.
  AI_PROVIDER,

  GROK_MODEL: process.env.GROK_MODEL || '',

  // xAI authentication: false (default) uses GemiX's own OAuth store
  // (src/data/credentials/xai.json, filled by `npm run auth -- login xai`);
  // true uses the static XAI_API_KEY instead and needs no OAuth settings.
  XAI_USE_API_KEY,
  XAI_API_KEY: process.env.XAI_API_KEY || '',
  XAI_BASE_URL: (process.env.XAI_BASE_URL || 'https://api.x.ai/v1').replace(/\/+$/, ''),

  // xAI OAuth endpoints for the native login/refresh. Public values belonging to
  // xAI's own open-source client, so they are deployment data rather than
  // secrets — and they carry no default, because a wrong endpoint would fail
  // every login with no way to tell it apart from a real refusal.
  XAI_OAUTH_CLIENT_ID: process.env.XAI_OAUTH_CLIENT_ID || '',
  XAI_OAUTH_AUTHORIZE_URL: process.env.XAI_OAUTH_AUTHORIZE_URL || '',
  XAI_OAUTH_TOKEN_URL: process.env.XAI_OAUTH_TOKEN_URL || '',
  XAI_OAUTH_SCOPE: process.env.XAI_OAUTH_SCOPE || 'offline_access',
  XAI_OAUTH_REDIRECT_URI: process.env.XAI_OAUTH_REDIRECT_URI || 'http://127.0.0.1:8976/callback',

  // ChatGPT/Codex subscription profile (AI_PROVIDER=chatgpt). The OAuth values
  // are the ones the official open-source Codex CLI publishes.
  CHATGPT_MODEL: process.env.CHATGPT_MODEL || '',
  CHATGPT_BASE_URL: (process.env.CHATGPT_BASE_URL || 'https://chatgpt.com/backend-api/codex').replace(/\/+$/, ''),
  CHATGPT_OAUTH_CLIENT_ID: process.env.CHATGPT_OAUTH_CLIENT_ID || 'app_EMoamEEZ73f0CkXaXp7hrann',
  CHATGPT_OAUTH_AUTHORIZE_URL: process.env.CHATGPT_OAUTH_AUTHORIZE_URL || 'https://auth.openai.com/oauth/authorize',
  CHATGPT_OAUTH_TOKEN_URL: process.env.CHATGPT_OAUTH_TOKEN_URL || 'https://auth.openai.com/oauth/token',
  CHATGPT_OAUTH_SCOPE: process.env.CHATGPT_OAUTH_SCOPE || 'openid profile email offline_access',
  CHATGPT_OAUTH_REDIRECT_URI: process.env.CHATGPT_OAUTH_REDIRECT_URI || 'http://localhost:1455/auth/callback',

  // Claude subscription profile (AI_PROVIDER=claude): the long-lived token of
  // `claude setup-token`, which bills the Claude plan. No ANTHROPIC_* variable
  // is read anywhere, so a Claude turn can never fall back to the pay-per-use
  // API. Each concurrent turn runs its own Claude Code process.
  CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN || '',
  CLAUDE_MODEL: process.env.CLAUDE_MODEL || 'claude-sonnet-5-5',
  CLAUDE_MAX_CONCURRENT_TURNS: toIntInRange(process.env.CLAUDE_MAX_CONCURRENT_TURNS, 1, 16, 4),

  OPENROUTER_BASE_URL: process.env.OPENROUTER_BASE_URL,
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  OPENROUTER_HTTP_REFERER: process.env.OPENROUTER_HTTP_REFERER,
  MUSIC_MODEL: process.env.MUSIC_MODEL,
  MUSIC_STATS_URL: process.env.MUSIC_STATS_URL,
  MUSIC_WRAP_URL: process.env.MUSIC_WRAP_URL,
  // Main-brain model when AI_PROVIDER=openrouter (unrelated to MUSIC_MODEL,
  // which the music tool keeps whatever the main brain runs on).
  OPENROUTER_MAIN_MODEL: process.env.OPENROUTER_MAIN_MODEL || '',

  // Any other Responses-compatible endpoint (AI_PROVIDER=custom).
  CUSTOM_RESPONSES_BASE_URL: (process.env.CUSTOM_RESPONSES_BASE_URL || '').replace(/\/+$/, ''),
  CUSTOM_RESPONSES_API_KEY: process.env.CUSTOM_RESPONSES_API_KEY || '',
  CUSTOM_RESPONSES_MODEL: process.env.CUSTOM_RESPONSES_MODEL || '',

  IMAGE_GEN_MODEL: process.env.IMAGE_GEN_MODEL || '',
  VIDEO_GEN_MODEL: process.env.VIDEO_GEN_MODEL || '',

  // Cloudflare Workers AI: the free-tier backend behind STT on every profile
  // and behind image generation where xAI Imagine is absent. Each account
  // carries its own daily neuron allowance, so the pool is a list of id/token
  // pairs and GemiX works through it one account at a time
  // (media/cloudflareAccounts.js). With the list empty the backend reports
  // itself unconfigured instead of guessing.
  CLOUDFLARE_AI_ACCOUNTS,
  CLOUDFLARE_STT_MODEL: process.env.CLOUDFLARE_STT_MODEL || '@cf/openai/whisper-large-v3-turbo',
  CLOUDFLARE_IMAGE_MODEL: process.env.CLOUDFLARE_IMAGE_MODEL || '@cf/black-forest-labs/flux-2-klein-4b',

  // xAI's own transcription endpoint, relative to XAI_BASE_URL. It carries no
  // default because the path is not published: unset means the STT feature
  // resolves to its Cloudflare fallback rather than posting to a guessed URL.
  XAI_STT_PATH: process.env.XAI_STT_PATH || '',

  // Cartesia Sonic: the primary TTS backend on every provider profile. Each
  // account carries its own monthly free credit allowance, so the pool is a
  // list and GemiX works through it one key at a time (media/cartesiaKeyRing.js).
  // With the list empty, TTS is simply the Microsoft Edge fallback, which needs
  // no credential.
  CARTESIA_API_KEYS: toList(process.env.CARTESIA_API_KEYS),
  CARTESIA_BASE_URL: (process.env.CARTESIA_BASE_URL || 'https://api.cartesia.ai').replace(/\/+$/, ''),
  CARTESIA_MODEL: process.env.CARTESIA_MODEL || 'sonic-3.6',
  CARTESIA_VERSION: process.env.CARTESIA_VERSION || '2026-08-14',

  // Starting voice for a chat that never set one. Only 'male' and 'female'
  // exist: both TTS backends map them to their own voices (media/ttsVoices.js).
  TTS_VOICE: /^female$/i.test(process.env.TTS_VOICE || '') ? 'female' : 'male',

  // The emergency remote (src/remote): the token it signs in with, and the one
  // Discord account it obeys and writes to.
  DISCORD_BOT_TOKEN: process.env.DISCORD_BOT_TOKEN,
  DISCORD_OWNER_ID,

  BOT_EMAIL: process.env.BOT_EMAIL,
  BOT_PASS: process.env.BOT_PASS,
  MUSIC_WRAP_PASSWORD: process.env.MUSIC_WRAP_PASSWORD,
  GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  GITHUB_REPO: process.env.GITHUB_REPO,
  GEMIX_NOTIFY_URL: process.env.GEMIX_NOTIFY_URL,
  // Address the internal notify server binds to. Loopback keeps it host-only,
  // but the sandbox proxy posts from inside Docker and cannot reach the host's
  // loopback: a deployment that wants those alerts sets this to the Docker
  // bridge gateway the proxy sees (typically 172.17.0.1).
  GEMIX_NOTIFY_BIND: process.env.GEMIX_NOTIFY_BIND || '127.0.0.1',
  // Port of that server, taken from GEMIX_NOTIFY_URL: the server listens on it
  // and the emergency remote (src/remote) asks it there about WhatsApp.
  INTERNAL_SERVER_PORT,
  GEMIX_PUBLIC_ATTACHMENT_BASE_URL: process.env.GEMIX_PUBLIC_ATTACHMENT_BASE_URL,
  GEMIX_TEMP_FILE_PORT,

  MAINTENANCE_MODE: toBool(process.env.MAINTENANCE_MODE, false),
  STARTUP_SYSTEM_CLEANUP: toBool(process.env.STARTUP_SYSTEM_CLEANUP, false),
  // true: users pick the reasoning effort per chat with manage_preferences.
  // false: every turn runs at the provider profile's default effort, and the
  // tool and CurrentSettings no longer offer the choice.
  USER_EFFORT_CHOICE: toBool(process.env.USER_EFFORT_CHOICE, true),

  // Media quota reset (Europe/Rome). Used for period keys + prompt/tool wording.
  // Hour/minute apply to both the daily and the weekly caps; the weekday only to
  // the weekly ones: 0=Sunday … 6=Saturday (default Monday=1). Hour 0–23,
  // minute 0–59 (default 00:00).
  MEDIA_QUOTA_RESET_WEEKDAY: toIntInRange(process.env.MEDIA_QUOTA_RESET_WEEKDAY, 0, 6, 1),
  MEDIA_QUOTA_RESET_HOUR: toIntInRange(process.env.MEDIA_QUOTA_RESET_HOUR, 0, 23, 0),
  MEDIA_QUOTA_RESET_MINUTE: toIntInRange(process.env.MEDIA_QUOTA_RESET_MINUTE, 0, 59, 0),

  LOG_LEVEL: process.env.LOG_LEVEL || 'info',
  FFPROBE_PATH: process.env.FFPROBE_PATH || 'ffprobe',
  FFMPEG_PATH: process.env.FFMPEG_PATH || 'ffmpeg',
  TESSERACT_PATH: process.env.TESSERACT_PATH || 'tesseract',

  GEMIX_SANDBOX_IMAGE: process.env.GEMIX_SANDBOX_IMAGE || 'gemix-sandbox:latest',
  GEMIX_SANDBOX_NETWORK: process.env.GEMIX_SANDBOX_NETWORK || 'gemix_sandbox_net',
  GEMIX_SANDBOX_PROXY_HOST: process.env.GEMIX_SANDBOX_PROXY_HOST || 'gemix-sandbox-proxy',
  GEMIX_SANDBOX_PROXY_PORT: process.env.GEMIX_SANDBOX_PROXY_PORT || '8080',

  // Local SearXNG instance used by the search_image tool (JSON API).
  // Bind to loopback only in production. No trailing slash.
  SEARCH_IMAGE_BASE_URL,

  // agent-search sidecar in front of the same SearXNG: text search and page
  // reading for search_web / read_page. Loopback only, no trailing slash. The
  // token is optional and only set when the sidecar itself requires one.
  AGENT_SEARCH_BASE_URL,
  AGENT_SEARCH_TOKEN: process.env.AGENT_SEARCH_TOKEN || '',

  GEMIX_NOTIFY_SECRET: process.env.GEMIX_NOTIFY_SECRET || '',

  // Browser WhatsApp Web runs in. Empty means "let Puppeteer resolve the
  // browser it installed for itself", which is the supported setup: Ubuntu's
  // `chromium` package is a confined snap that Puppeteer cannot drive through
  // executablePath. Set it only for a deployment with a real system binary.
  CHROMIUM_PATH: process.env.CHROMIUM_PATH || '',

  // Phone number (digits, country code first) of the dedicated WhatsApp account.
  // Set, that account links by a pairing code printed in the log instead of a QR
  // scan. Unset, it links by QR.
  WA_DEDICATED_PAIRING_PHONE: (process.env.WA_DEDICATED_PAIRING_PHONE || '').replace(/\D/g, ''),

  // Phone number (digits, country code first) of the personal WhatsApp account.
  // Set, that account links by a pairing code printed in the log instead of a QR
  // scan. Unset, it links by QR.
  WA_PERSONAL_PAIRING_PHONE: (process.env.WA_PERSONAL_PAIRING_PHONE || '').replace(/\D/g, ''),

  // Minecraft server on the admin's PC (src/minecraft). GemiX wakes the PC with
  // a magic packet to MINECRAFT_PC_MAC, sent to MINECRAFT_PC_BROADCAST, and
  // then talks to the agent at MINECRAFT_PC_HOST:MINECRAFT_AGENT_PORT with
  // MINECRAFT_AGENT_TOKEN. The emergency remote (src/remote) does the same with
  // the same settings. The agent runs on the PC from this same file and starts
  // MINECRAFT_SERVER_SCRIPT. The feature is off in GemiX while MINECRAFT_ENABLED
  // is false or the host, the MAC or the token is missing; the switch is GemiX's
  // alone, the remote and the agent ignore it.
  MINECRAFT_ENABLED: toBool(process.env.MINECRAFT_ENABLED, true),
  MINECRAFT_PC_HOST: process.env.MINECRAFT_PC_HOST || '',
  MINECRAFT_PC_MAC: process.env.MINECRAFT_PC_MAC || '',
  MINECRAFT_PC_BROADCAST: process.env.MINECRAFT_PC_BROADCAST || '255.255.255.255',
  MINECRAFT_AGENT_PORT: toIntInRange(process.env.MINECRAFT_AGENT_PORT, 1, 65535, 25580),
  MINECRAFT_AGENT_TOKEN: process.env.MINECRAFT_AGENT_TOKEN || '',
  MINECRAFT_SERVER_SCRIPT: process.env.MINECRAFT_SERVER_SCRIPT || '',

  SUBPROCESS_BASE_ENV
};

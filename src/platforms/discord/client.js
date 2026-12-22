// src/platforms/discord/client.js
//
// Discord platform adapter: initializes the discord.js client, handles
// messageCreate events in forum threads, builds multimodal history,
// and sends responses (text + attachments) back to Discord.
// Only activates inside the configured DISCORD_THREAD_NAME category.

import { Client, GatewayIntentBits, Partials, AttachmentBuilder, Events } from 'discord.js';
import envConfig from '../../config/env.js';
import constants from '../../config/constants.js';

const { DISCORD_BOT_TOKEN, GUILD_ID } = envConfig;
const { DISCORD_THREAD_NAME, MAX_HISTORY, PLATFORM_DISCORD } = constants;

import { identifyUser } from '../../utils/userIdentifier.js';
import { formatTimestamp } from '../../utils/time.js';
import { ingressDiscordAttachment } from '../../utils/incomingMediaIngress.js';
import { resolveChatWorkspaceId } from '../../utils/workspaceId.js';
import { assistantTextItem, userItem } from '../../ai/responsesItems.js';
import { mapWithConcurrency } from '../../utils/concurrency.js';
import { enqueueBatchedTurn } from '../../utils/batchIngress.js';
import { pickLatestBatchEntry } from '../../utils/batchContext.js';
import {
  attachmentFilenameHints,
  stripRedundantAttachmentCaption,
  stripRedundantFilenameBesideAttachmentTag
} from '../../utils/attachmentCaption.js';
import { createLogger } from '../../utils/logger.js';
import { toDiscordAttachmentArgs } from '../../utils/attachments.js';
import { sendAttachmentsWithFallback, buildFallbackAttachmentMessage } from '../../utils/attachmentFallback.js';
import { partitionAttachments, PLATFORM } from '../../utils/attachmentDelivery.js';
import {
  stripOutgoingDeliveryArtifacts,
  cleanIncomingText,
  formatLabeledUserContent
} from '../../utils/text.js';
import { notifyAdminDetailed, withAdminNotificationPolicy } from '../../utils/adminNotifier.js';
import { sanitizeDiscordThreadTitle  } from '../../utils/discord.js';
import { fetchHistoryWithTimeout  } from '../../utils/historyFetch.js';
import { runTurnPipeline  } from '../../utils/turnPipeline.js';
import { processDiscordQuotedReply  } from '../../utils/quoteIngress.js';
import { materializeDiscordBatchContent  } from '../../utils/batchContentRefresh.js';
import { discordReactionTag  } from '../../utils/reactions.js';
import { isSystemMessage  } from '../../config/systemMessages.js';
import { wrapSystemNotification  } from '../../utils/systemTags.js';
import { createDeliveryReceipt } from '../../utils/deliveryReceipt.js';
import { withPromiseTimeout } from '../../utils/promiseTimeout.js';

const log = createLogger('DISCORD');

// Max parallel attachment ingresses while building one history window
// (see WA shared.js).
const HISTORY_INGRESS_CONCURRENCY = 15;

let discordClient;
const DISCORD_LOGIN_ATTEMPTS = 5;
const DISCORD_LOGIN_TIMEOUT_MS = 60_000;
const DISCORD_LOGIN_MAX_DELAY_MS = 30_000;

async function loginDiscordWithRetry(client, token, options = {}) {
  const maxAttempts = options.maxAttempts || DISCORD_LOGIN_ATTEMPTS;
  const timeoutMs = options.timeoutMs || DISCORD_LOGIN_TIMEOUT_MS;
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await withPromiseTimeout(
        Promise.resolve().then(() => client.login(token)),
        timeoutMs,
        'Discord login'
      );
      return { attempts: attempt };
    } catch (err) {
      lastError = err;
      if (attempt >= maxAttempts) break;
      const delayMs = Math.min(1000 * Math.pow(2, attempt - 1), DISCORD_LOGIN_MAX_DELAY_MS);
      await sleep(delayMs);
    }
  }
  const failure = new Error(`Discord login failed after ${maxAttempts} attempts: ${lastError?.message || lastError}`);
  failure.cause = lastError;
  throw failure;
}

/**
 * Initialize Discord bot client.
 * Sets up event handlers for client ready state and message creation in threads.
 * Bot will only respond in threads within the "gemix" forum category.
 * @returns {object} The discord.js Client instance
 */
async function initDiscord(options = {}) {
  discordClient = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildScheduledEvents
    ],
    partials: [Partials.Message, Partials.Channel]
  });

  discordClient.on(Events.ClientReady, () => {
    discordClient.gemixLifecycleState = { status: 'ready', error: null };
    log.info(`Bot ready: ${discordClient.user.tag}`);
  });

  discordClient.on('messageCreate', async (msg) => {
    try {
      await onDiscordMessage(msg);
    } catch (err) {
      log.error('\nCritical error:');
      log.error(`   ${err.message}`);
      log.error(`   Stack: ${err.stack?.split('\n').slice(0, 3).join('\n   ')}`);
    }
  });

  discordClient.gemixLifecycleState = { status: 'connecting', error: null };
  try {
    await loginDiscordWithRetry(discordClient, DISCORD_BOT_TOKEN, options.login);
  } catch (err) {
    discordClient.gemixLifecycleState = { status: 'failed', error: err.message };
    log.error('Discord login failed:', err.message);
    if (typeof options.onFatal === 'function') await options.onFatal('Discord login failed', err);
    throw err;
  }
  return discordClient;
}

/**
 * Split a long text into Discord-compatible chunks (max 2000 chars).
 * Preserves line boundaries; only splits mid-line when a single line exceeds the limit.
 * @param {string} text - Message text to split
 * @param {number} [maxLen=2000] - Maximum characters per chunk
 * @returns {string[]} Array of chunks, each within maxLen
 */
function splitDiscordMessage(text, maxLen = 2000) {
  const chunks = [];
  let current = '';
  for (const line of text.split('\n')) {
    const separator = current ? '\n' : '';
    if ((current + separator + line).length > maxLen) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      if (line.length > maxLen) {
        // Single line exceeds limit: split on last space within maxLen
        let rest = line;
        while (rest.length > maxLen) {
          const cut = rest.lastIndexOf(' ', maxLen);
          const pos = cut > 0 ? cut : maxLen;
          chunks.push(rest.substring(0, pos).trimEnd());
          rest = rest.substring(pos).trimStart();
        }
        current = rest;
      } else {
        current = line;
      }
    } else {
      current = current + separator + line;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function discordMessageHasUsableContent(msg) {
  if (!msg) return false;
  // Discord system events (channel rename, pin notice, thread created, …)
  // have type ≠ Default/Reply/… and must not enter the AI conversation.
  if (msg.system) return false;
  if (msg.content && String(msg.content).trim()) return true;
  if (msg.attachments && msg.attachments.size > 0) return true;
  if (msg.reference?.messageId) return true;
  return false;
}

/**
 * One channel.messages.fetch per turn. Used for history build and batch ingress.
 * The thread's opening post is its description, not a message, so it never
 * counts toward the window.
 * @returns {{ raw: import('discord.js').Collection, recentMessageIds: Set<string> }}
 */
async function fetchDiscordMessageWindow(channel, starterMessageId) {
  const raw = await channel.messages.fetch({ limit: MAX_HISTORY + 5 });
  const recentMessageIds = new Set(
    [...raw.values()]
      .filter(m => !starterMessageId || m.id !== starterMessageId)
      .reverse()
      .slice(-MAX_HISTORY)
      .map(m => m.id)
  );
  return { raw, recentMessageIds };
}

/**
 * Build content parts for the current Discord message (quoted media, inline
 * text files, attachment tags). History is supplied separately at batch fire.
 */
async function buildDiscordIncomingContentParts(msg, channel, historyStorageId, recentMessageIds, senderName) {
  let textBody = msg.content || '';
  const workspaceId = resolveChatWorkspaceId(PLATFORM_DISCORD, channel, historyStorageId);
  const { prefix, mediaParts: quotedMediaParts } = await processDiscordQuotedReply(
    msg, channel, historyStorageId, recentMessageIds, { includeQuotedMedia: true, workspaceId }
  );
  textBody = prefix + textBody;

  const contentParts = [...quotedMediaParts];
  const attachmentTags = [];

  // The message being answered and the one it replies to are the only sources
  // of inline images, and they share the per-turn cap.
  let imagesInlined = quotedMediaParts.length;
  for (const att of msg.attachments.values()) {
    const ingress = await ingressDiscordAttachment(att, historyStorageId, {
      metadataDurationSec: Number(att.duration || 0),
      workspaceId,
      inline: true,
      imagesInlined
    });
    if (ingress.oversize) {
      attachmentTags.push({ tag: ingress.tag, name: att.name, syncedPath: null });
      textBody = `${textBody} ${ingress.textFragment.trim()}`.trim();
      continue;
    }
    contentParts.push(...ingress.contentParts);
    imagesInlined += ingress.contentParts.length;
    attachmentTags.push({ tag: ingress.tag, name: ingress.name, syncedPath: ingress.syncedPath });
    textBody = `${textBody} ${ingress.textFragment.trim()}`.trim();
  }

  if (attachmentTags.length > 0 && textBody) {
    for (const { tag, name, syncedPath } of attachmentTags) {
      const hints = attachmentFilenameHints(name, name, syncedPath);
      textBody = stripRedundantAttachmentCaption(textBody, hints);
      textBody = stripRedundantFilenameBesideAttachmentTag(textBody, tag, hints);
    }
  }

  // Emoji reactions on the current message → inline tag.
  const reactionTag = discordReactionTag(msg);
  if (reactionTag) textBody = `${textBody} ${reactionTag}`.trim();

  if (textBody) {
    const tsMs = msg.createdAt?.getTime?.() || Date.now();
    contentParts.unshift({ type: 'input_text', text: formatLabeledUserContent(tsMs, senderName, textBody) });
  }

  return contentParts;
}

async function onDiscordMessage(msg) {
  if (!discordClient?.isReady?.()) {
    log.info('   Skipping Discord message until client is ready (not queued)');
    return;
  }
  if (msg.author.id === discordClient.user.id) return;
  if (msg.author.bot) return;
  // Rename / pin / join notices etc. — not user chat (also filtered in history).
  if (msg.system) return;

  const channel = msg.channel;
  if (!channel.isThread()) return;

  const parent = channel.parent;
  if (!parent) return;

  if (parent.name.toLowerCase() !== DISCORD_THREAD_NAME) return;

  if (!discordMessageHasUsableContent(msg)) return;

  // Discord will not create a forum thread without an opening post, and the API
  // then returns that post as the thread's first message. It is the thread's
  // description, not something said to GemiX: it never starts a turn, and its
  // id is carried along so the history and the quote window leave it out too.
  // The post shares the thread's id, so no fetch is needed to recognise it.
  const starterMessageId = channel.id;
  if (msg.id === starterMessageId) return;

  const guild = discordClient.guilds.cache.get(GUILD_ID);
  if (!guild) {
    log.warn(`Guild ${GUILD_ID} not in cache — member nicknames/events/emojis omitted for this message`);
  }
  let guildMember = null;
  if (guild) {
    try {
      guildMember = await guild.members.fetch(msg.author.id);
    } catch { /* member may have left */ }
  }

  const userIdentity = identifyUser({
    platform: PLATFORM_DISCORD,
    userId: msg.author.id,
    discordUsername: msg.author.username,
    discordDisplayName: msg.author.displayName || msg.author.globalName,
    discordNickname: guildMember?.nickname
  });

  const senderName = guildMember?.nickname || msg.author.displayName || msg.author.username;
  const historyStorageId = channel.id;

  const batchKey = `discord:${channel.id}`;
  const batchEntry = {
    msg,
    messageId: msg.id,
    authorUserId: msg.author.id,
    historyStorageId,
    channel,
    starterMessageId,
    guild,
    guildMember,
    userIdentity,
    userName: senderName,
    stopLockRenew: null
  };

  const status = enqueueBatchedTurn({
    batchKey,
    entry: batchEntry,
    handler: _handleDiscordBatch,
    log,
    discardLogLabel: `thread ${channel.id}`,
    describeLiveMessage: () => ({
      userName: senderName,
      senderId: msg.author.id,
      text: msg.content || '',
      timestampMs: msg.createdTimestamp,
      hasMedia: msg.attachments.size > 0
    })
  });
  if (status === 'batched') {
    log.info(`   Batching additional message for ${batchKey}`);
  }
}

async function _discordGuildExtras(guild) {
  if (!guild) return { availableEmojis: '', serverEvents: '' };

  let availableEmojis = '';
  try {
    const emojis = guild.emojis.cache;
    if (emojis.size > 0) {
      availableEmojis = emojis.map(e => `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>`).join(' ');
    }
  } catch { /* ignore */ }

  let serverEvents = '';
  try {
    const events = await guild.scheduledEvents.fetch();
    if (events.size > 0) {
      const nowTime = Date.now();
      const upcoming = events.filter(e => new Date(e.scheduledStartAt).getTime() > nowTime);
      if (upcoming.size > 0) {
        serverEvents = upcoming.map(e => `${e.name} - ${formatTimestamp(e.scheduledStartAt)}`).join('; ');
      }
    }
  } catch { /* ignore */ }
  return { availableEmojis, serverEvents };
}

async function _sendDiscordLinkFallback(channel, attachments, buildFallback = buildFallbackAttachmentMessage) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return { linked: 0, failures: [] };
  }
  try {
    const fallbackData = buildFallback(attachments, { platform: PLATFORM.DISCORD });
    const failures = fallbackData.failedAttachments.map(item => ({
      component: 'attachment_link',
      name: item.attachment?.name || 'unknown',
      error: item.error || 'Could not create a fallback link.'
    }));
    if (fallbackData.fallbackAttachments.length === 0) return { linked: 0, failures };
    try {
      await channel.send({ content: fallbackData.message });
      log.info(`   Sent Discord fallback links for ${fallbackData.fallbackAttachments.length} attachment(s)`);
      return { linked: fallbackData.fallbackAttachments.length, failures };
    } catch (err) {
      return {
        linked: 0,
        failures: [
          ...failures,
          ...fallbackData.fallbackAttachments.map(attachment => ({
            component: 'attachment_link',
            name: attachment.name || 'unknown',
            error: err.message
          }))
        ]
      };
    }
  } catch (err) {
    log.error(`   Failed to send Discord link fallback: ${err.message}`);
    return {
      linked: 0,
      failures: attachments.map(attachment => ({
        component: 'attachment_link',
        name: attachment?.name || 'unknown',
        error: err.message
      }))
    };
  }
}

async function deliverDiscordResponse(channel, response) {
  const finalText = stripOutgoingDeliveryArtifacts(response.text || '');
  const newTitle = response.discordTitle || '';

  const { direct: hostable, linkOnly } = partitionAttachments(response.attachments, PLATFORM.DISCORD);
  const files = hostable
    .map((att) => toDiscordAttachmentArgs(att))
    .filter(Boolean)
    .map((a) => new AttachmentBuilder(a.data, { name: a.name }));

  let textAccepted = false;
  let direct = 0;
  let linked = 0;
  const failures = [];

  /** One batch send failed: retry the files one by one, then link what still won't go. */
  const sendFilesIndividually = async () => {
    const result = await sendAttachmentsWithFallback(hostable, async (att) => {
      const a = toDiscordAttachmentArgs(att);
      if (!a) throw new Error('Invalid attachment');
      await channel.send({ files: [new AttachmentBuilder(a.data, { name: a.name })] });
    }, { platform: PLATFORM.DISCORD });
    direct += result.sent.length;
    failures.push(...result.fallbackFailures.map(item => ({
      component: 'attachment',
      name: item.attachment?.name || 'unknown',
      error: item.error || 'Could not create a fallback link.'
    })));
    if (result.fallbackAttachments.length > 0) {
      try {
        await channel.send({ content: result.fallbackMessage });
        linked += result.fallbackAttachments.length;
      } catch (err) {
        failures.push(...result.fallbackAttachments.map(attachment => ({
          component: 'attachment_link',
          name: attachment.name || 'unknown',
          error: err.message
        })));
      }
    }
  };

  if (finalText) {
    const chunks = splitDiscordMessage(finalText);
    if (chunks.length > 1) log.info(`   Message split into ${chunks.length} parts`);
    let acceptedChunks = 0;
    try {
      for (const chunk of chunks) {
        await channel.send({ content: chunk });
        acceptedChunks++;
      }
      textAccepted = true;
    } catch (err) {
      direct += acceptedChunks;
      failures.push({ component: 'text', error: err.message });
    }
  }

  if (files.length > 0) {
    try {
      await channel.send({ files });
      direct += hostable.length;
      log.info('   Discord files sent');
    } catch (err) {
      log.error(`   Failed to send files directly: ${err.message}. Using fallback...`);
      try {
        await sendFilesIndividually();
      } catch (fallbackErr) {
        failures.push(...hostable.map(attachment => ({
          component: 'attachment',
          name: attachment?.name || 'unknown',
          error: fallbackErr.message
        })));
      }
    }
  } else if (!finalText && linkOnly.length === 0) {
    log.warn('   No content or files to send');
    failures.push({ component: 'response', error: 'No deliverable text or attachments.' });
  }

  if (linkOnly.length > 0) {
    const fallback = await _sendDiscordLinkFallback(channel, linkOnly);
    linked += fallback.linked;
    failures.push(...fallback.failures);
  }

  if (newTitle && newTitle.length > 0) {
    const safeTitle = sanitizeDiscordThreadTitle(newTitle);
    if (safeTitle) {
      channel.setName(safeTitle)
        .then(() => log.info(`   Thread renamed: "${safeTitle}"`))
        .catch(err => log.error('Thread rename error:', err.message));
    }
  }

  return createDeliveryReceipt({ textAccepted, direct, linked, failures });
}

async function _handleDiscordBatch(entries) {
  const first = entries[0];
  const { channel, starterMessageId, historyStorageId, guild, lockLease, stopLockRenew } = first;
  // One fetch per turn, shared by the history build and the quote window.
  // Closed over rather than stashed on a batch entry, which is not a channel
  // the pipeline declares.
  let messageWindow = null;

  await runTurnPipeline({
    log,
    lockKey: `discord:${channel.id}`,
    platform: PLATFORM_DISCORD,
    lockLease,
    stopLockRenew,
    entries,
    discardLogLabel: `thread ${channel.id}`,
    // Every message in a gemix thread starts a turn, so mid-turn ones are only
    // certainly for GemiX when they come from the person it is already
    // answering. The rest of the thread returns in the next turn's history.
    restrictLiveMessagesToSpeaker: true,
    loadHistory: async ({ entries: ents }) => {
      const excludeMessageIds = new Set(ents.map(e => e.messageId).filter(Boolean));
      return fetchHistoryWithTimeout(
        async (signal) => {
          messageWindow = await fetchDiscordMessageWindow(channel, starterMessageId);
          signal.throwIfAborted();
          return buildDiscordHistory(
            channel, starterMessageId, historyStorageId, excludeMessageIds, messageWindow, { signal }
          );
        },
        log,
        'DISCORD'
      );
    },
    prepareSession: async () => {
      try { await channel.sendTyping(); } catch { /* ignore */ }
      return {};
    },
    buildHandlerCtx: async ({ entries: ents, history, historyLoadIncomplete, latest }) => {
      // Only missing if the history fetch above timed out before it landed.
      const recentMessageIds = messageWindow?.recentMessageIds
        || (await fetchDiscordMessageWindow(channel, starterMessageId)).recentMessageIds;
      // Same contract as WhatsApp: the whole burst fuses into one role:user item.
      // Multi-attach on a single Discord message is already one unit natively.
      const { content, latestEntry } = await materializeDiscordBatchContent(
        ents,
        async (ent, ids) => buildDiscordIncomingContentParts(
          ent.msg, channel, historyStorageId, ids, ent.userName || 'Unknown'
        ),
        { recentMessageIds, pickLatest: latest || pickLatestBatchEntry(ents) }
      );
      const lat = latestEntry || latest || ents[0];
      const extras = await _discordGuildExtras(guild);
      return {
        platform: PLATFORM_DISCORD,
        isGroup: false,
        groupId: null,
        groupName: null,
        chatId: channel.id,
        userId: lat.authorUserId,
        userName: lat.userName,
        userIdentity: lat.userIdentity,
        content,
        history: Array.isArray(history) ? history : [],
        historyLoadIncomplete,
        threadName: channel.name,
        availableEmojis: extras.availableEmojis,
        serverEvents: extras.serverEvents,
        waJid: lat.userIdentity.member ? lat.userIdentity.member.wa : null,
        discordChannel: channel
      };
    },
    deliver: async (_ctx, response) => {
      return deliverDiscordResponse(channel, response);
    },
    onDeliverError: async (ctx, err) => {
      try {
        const adminIsCaller = Boolean(ctx?.userIdentity?.isAdmin);
        await withAdminNotificationPolicy({
          suppress: adminIsCaller,
          reason: adminIsCaller ? 'The administrator is the current caller.' : ''
        }, () => notifyAdminDetailed(
          'Discord Chat Delivery',
          `Failed to send response in channel ${channel.id}: ${err.message}`
        ));
      } catch { /* ignore */ }
      try {
        await channel.send({ content: '❌ Si è verificato un errore nell\'invio della risposta.' });
      } catch { /* ignore */ }
    }
  });
}

/**
 * @param {import('discord.js').TextChannel|import('discord.js').ThreadChannel} channel
 * @param {string|null} starterMessageId - the thread's opening post (its description), excluded from history
 * @param {string} historyStorageId - history storage identifier
 * @param {Set<string>|string|null} [excludeMessageIds] - Discord message IDs to omit
 *   (current batch); the merged user turn is passed separately as ctx.content.
 * @param {{raw: import('discord.js').Collection, recentMessageIds: Set<string>}} window
 *   - shared with the quote window, one fetch per turn (see fetchDiscordMessageWindow)
 * @returns {Promise<Array>} the history items, oldest first
 */
async function buildDiscordHistory(channel, starterMessageId, historyStorageId, excludeMessageIds, window, options = {}) {
  const { signal = null } = options;
  signal?.throwIfAborted();
  const raw = window.raw;
  // Quote window from fetchDiscordMessageWindow (starter id is excluded there so
  // reply-to-starter is treated as outside recent model history).
  const recentMessageIds = window.recentMessageIds;
  const messageById = new Map([...raw.values()].map(m => [m.id, m]));

  const exclude = excludeMessageIds instanceof Set
    ? excludeMessageIds
    : (excludeMessageIds ? new Set([excludeMessageIds]) : null);

  const messages = [...raw.values()]
    .filter(m => (!starterMessageId || m.id !== starterMessageId) && (!exclude || !exclude.has(m.id)))
    // CHANNEL_NAME_CHANGE (type 4) and other Discord system events: author is
    // the renamer (often GemiX), content is just the new title — without this
    // they were mapped to role:assistant and polluted model history/cache.
    .filter(m => !m.system)
    .reverse()
    .slice(-MAX_HISTORY);

  const history = [];
  const workspaceId = resolveChatWorkspaceId(PLATFORM_DISCORD, channel, historyStorageId);

  async function processDiscordHistoryMessage(m) {
    signal?.throwIfAborted();
    const ts = formatTimestamp(m.createdAt);
    const isBot = m.author.id === discordClient.user.id;
    let textContent = cleanIncomingText(m.content || '');

    for (const att of m.attachments.values()) {
      // History is tags only, on every platform: the model opens what it needs
      // with read_file instead of the window carrying every past file.
      const ingress = await ingressDiscordAttachment(att, historyStorageId, {
        workspaceId,
        inline: false,
        metadataDurationSec: Number(att.duration || 0),
        signal
      });
      signal?.throwIfAborted();
      if (ingress.oversize) {
        textContent = `${textContent} ${ingress.textFragment.trim()}`.trim();
        continue;
      }
      const captionHints = attachmentFilenameHints(att.name, ingress.name, ingress.syncedPath);
      textContent = stripRedundantAttachmentCaption(textContent, captionHints);
      textContent = stripRedundantFilenameBesideAttachmentTag(
        textContent,
        ingress.tag,
        captionHints
      );
      textContent = `${textContent} ${ingress.textFragment.trim()}`.trim();
    }

    // Preserve reply chains in history (text-only; quoted media lives on its own entry).
    if (m.reference?.messageId) {
      try {
        const quoted = await processDiscordQuotedReply(
          m, channel, historyStorageId, recentMessageIds, {
            includeQuotedMedia: false,
            messageById,
            workspaceId
          }
        );
        if (quoted.prefix) {
          textContent = `${quoted.prefix}${textContent || ''}`.trimEnd();
        }
      } catch (err) {
        if (signal?.aborted) throw signal.reason || err;
        log.warn(`History quote expand failed: ${err.message}`);
      }
    }

    if (!textContent) return null;

    // Emoji reactions on this message (user or GemiX message) → inline tag.
    const reactionTag = discordReactionTag(m);
    if (reactionTag) textContent = `${textContent} ${reactionTag}`.trim();

    // Program-attributed posts by our account (banners and cross-member
    // deliveries) are notices, not GemiX replies: they go in as role:user
    // inside <system-notification>. See utils/systemTags.js.
    const isSystemNotice = isBot && isSystemMessage(textContent);
    const senderName = m.member?.nickname || m.author.displayName || m.author.username;
    let finalText;
    if (isSystemNotice) finalText = wrapSystemNotification(`[${ts}] ${textContent}`);
    else finalText = isBot ? textContent : `[${ts}] ${senderName}: ${textContent}`;

    return isBot && !isSystemNotice ? assistantTextItem(finalText) : userItem(finalText);
  }

  // Build entries in parallel, preserving order.
  const built = await mapWithConcurrency(messages, HISTORY_INGRESS_CONCURRENCY, processDiscordHistoryMessage);
  signal?.throwIfAborted();
  history.push(...built.filter(Boolean));

  return history;
}

export { initDiscord, loginDiscordWithRetry, deliverDiscordResponse, _sendDiscordLinkFallback };

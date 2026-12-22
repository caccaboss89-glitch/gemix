// Quote/reply handling when the referenced message is inside or outside MAX_HISTORY.
// Walks reply chains (A replies to B replies to C) and emits concatenated
// [In reply to: ...] prefixes so the model keeps cross-message context in both
// the current turn and rebuilt history.

import {
  REPLY_OUTSIDE_HISTORY_PREFIX,
  REPLY_CHAIN_TRUNCATED_PREFIX,
  cleanIncomingText
} from './text.js';
import { replaceMentionsInBody, resolveMentionsForMessage, resolveLidTagsInBody  } from './waMentions.js';
import { formatSpecialMessageText, formatWhatsAppContactText  } from './waSpecialMessages.js';
import { formatWhatsAppPollText  } from './pollParser.js';
import { ingressWaMessageMedia } from './incomingMediaIngress.js';
import { createLogger  } from './logger.js';

const log = createLogger('QuoteIngress');

/** Max hops to walk when expanding a reply chain (immediate quote = depth 0). */
const MAX_REPLY_CHAIN_DEPTH = 5;

/** Maximum quoted text retained for each reply-chain hop. */
const MAX_QUOTED_TEXT_CHARS = 800;

function truncateQuotedText(value) {
  const text = String(value || '').trim();
  const chars = Array.from(text);
  if (chars.length <= MAX_QUOTED_TEXT_CHARS) return text;
  return `${chars.slice(0, MAX_QUOTED_TEXT_CHARS - 1).join('').trimEnd()}…`;
}

function quotedPrefix(value) {
  const text = truncateQuotedText(value);
  return text ? `[In reply to: ${text}]\n` : '[In reply to a message]\n';
}

function waMessageKey(msg) {
  return msg?.id?._serialized || msg?.id?.id || null;
}

function isInRecentHistory(recentIds, key) {
  return Boolean(key) && recentIds instanceof Set && recentIds.has(key);
}

function _outsideResult() {
  return { prefix: REPLY_OUTSIDE_HISTORY_PREFIX, mediaParts: [] };
}

/**
 * Resolve one WhatsApp message into a single reply-prefix line (+ optional media).
 * @param {object} quoted
 * @param {{ isGroup?: boolean, historyStorageId?: string, includeMedia?: boolean,
 *   workspaceId?: string|null, imagesInlined?: number,
 *   lidCtx?: {phones: Set<string>, cache: Map<string, string|null>} }} opts
 * @returns {Promise<{ prefix: string, mediaParts: Array }>}
 */
async function formatWhatsAppQuotedLevel(quoted, opts = {}) {
  const {
    isGroup = false,
    historyStorageId = null,
    includeMedia = true,
    workspaceId = null,
    imagesInlined = 0,
    lidCtx = { phones: new Set(), cache: new Map() }
  } = opts;

  const quotedSpecial = formatSpecialMessageText(quoted);
  if (quotedSpecial !== null) {
    return { prefix: quotedPrefix(quotedSpecial), mediaParts: [] };
  }
  if (quoted.type === 'vcard' || quoted.type === 'multi_vcard') {
    return {
      prefix: quotedPrefix(formatWhatsAppContactText(quoted.body || '')),
      mediaParts: []
    };
  }
  if (quoted.type === 'poll_creation') {
    let questionBase = quoted.body || '';
    if (questionBase) {
      const mentionContacts = await resolveMentionsForMessage(quoted, isGroup);
      questionBase = replaceMentionsInBody(questionBase, mentionContacts);
      if (isGroup) questionBase = await resolveLidTagsInBody(questionBase, lidCtx.phones, lidCtx.cache);
    }
    const pollText = formatWhatsAppPollText(quoted, `[Poll] ${questionBase}`);
    return { prefix: quotedPrefix(pollText), mediaParts: [] };
  }

  let quotedText = '';
  if (quoted.body) {
    const mentionContacts = await resolveMentionsForMessage(quoted, isGroup);
    let rawQuoted = replaceMentionsInBody(quoted.body, mentionContacts);
    if (isGroup) rawQuoted = await resolveLidTagsInBody(rawQuoted, lidCtx.phones, lidCtx.cache);
    quotedText = cleanIncomingText(rawQuoted);
  }

  if (quoted.hasMedia) {
    const ingress = await ingressWaMessageMedia(quoted, historyStorageId, {
      workspaceId,
      inline: includeMedia,
      imagesInlined
    });
    const inner = ingress.textFragment.trim();
    const mediaParts = ingress.contentParts || [];
    // The attachment and its caption each get their own "[In reply to: …]" line.
    if (quotedText) {
      return {
        prefix: `${quotedPrefix(inner)}${quotedPrefix(quotedText)}`,
        mediaParts
      };
    }
    return {
      prefix: quotedPrefix(inner),
      mediaParts
    };
  }

  if (quotedText) {
    return { prefix: quotedPrefix(quotedText), mediaParts: [] };
  }

  return { prefix: '[In reply to a message]\n', mediaParts: [] };
}

/**
 * WhatsApp quoted message → concatenated reply-chain prefix + optional native media.
 * Media parts are only taken from the immediate quote (depth 0) when includeQuotedMedia.
 *
 * @param {object} msg
 * @param {string} historyStorageId
 * @param {Set<string>} recentMessageIds
 * @param {boolean} [isGroup=false]
 * @param {{ maxChainDepth?: number, includeQuotedMedia?: boolean,
 *   workspaceId?: string|null, imagesInlined?: number,
 *   lidCtx?: {phones: Set<string>, cache: Map<string, string|null>} }} [options]
 */
async function processWhatsAppQuotedReply(
  msg,
  historyStorageId,
  recentMessageIds,
  isGroup = false,
  options = {}
) {
  if (!msg?.hasQuotedMsg) return { prefix: '', mediaParts: [] };

  const maxChainDepth = options.maxChainDepth ?? MAX_REPLY_CHAIN_DEPTH;
  const includeQuotedMedia = options.includeQuotedMedia !== false;
  const lidCtx = options.lidCtx || { phones: new Set(), cache: new Map() };

  try {
    const levels = [];
    const mediaParts = [];
    const visited = new Set();
    const startKey = waMessageKey(msg);
    if (startKey) visited.add(startKey);

    let current = msg;
    for (let depth = 0; depth < maxChainDepth; depth++) {
      if (!current?.hasQuotedMsg) break;

      let quoted;
      try {
        quoted = await current.getQuotedMessage();
      } catch (err) {
        log.warn(`WA getQuotedMessage failed at depth ${depth}: ${err.message}`);
        levels.push(_outsideResult());
        break;
      }

      if (!quoted) {
        levels.push(_outsideResult());
        break;
      }

      const quotedKey = waMessageKey(quoted);
      if (quotedKey) {
        if (visited.has(quotedKey)) break;
        visited.add(quotedKey);
      }

      if (!isInRecentHistory(recentMessageIds, quotedKey)) {
        levels.push(_outsideResult());
        break;
      }

      const level = await formatWhatsAppQuotedLevel(quoted, {
        isGroup,
        historyStorageId,
        includeMedia: includeQuotedMedia && depth === 0,
        workspaceId: options.workspaceId || null,
        imagesInlined: options.imagesInlined || 0,
        lidCtx
      });
      levels.push(level);
      if (level.mediaParts?.length) mediaParts.push(...level.mediaParts);

      current = quoted;
    }

    // Root-first: oldest quoted context first, then the immediate reply target.
    let prefix = levels
      .slice()
      .reverse()
      .map((l) => l.prefix)
      .join('');
    // Depth cap hit while older hops still exist
    if (levels.length >= maxChainDepth && current?.hasQuotedMsg) {
      prefix = `${REPLY_CHAIN_TRUNCATED_PREFIX}${prefix}`;
    }

    return { prefix, mediaParts };
  } catch (err) {
    log.warn(`WA quoted message handling failed: ${err.message}`);
    return _outsideResult();
  }
}

export {
  processWhatsAppQuotedReply,
  MAX_QUOTED_TEXT_CHARS
};

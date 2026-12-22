// Delivery policy and attachment partitioning for outbound files.
// Normal delivery: link only when the file is too heavy for its destination.

import {
  attachmentSize,
  shouldWhatsAppUseTempLink,
  toEmailAttachment,
  toWhatsAppMediaArgs
} from './attachments.js';
import pkg from 'whatsapp-web.js';
const { MessageMedia } = pkg;

const PLATFORM = {
  WHATSAPP: 'whatsapp',
  EMAIL: 'email'
};

/** Direct email attach cap (nodemailer / provider comfort). */
const EMAIL_DIRECT_MAX_BYTES = 15 * 1024 * 1024;

/**
 * Conservative ceiling for the aggregate encoded attachment portion of one
 * email. Gmail's message limit applies after MIME/base64 expansion, not to the
 * sum of the source files. Keeping the estimated attachment payload at 20 MiB
 * leaves room inside the provider's 25 MiB message ceiling for the HTML body,
 * transport headers and boundary variation.
 */
const EMAIL_MIME_ATTACHMENT_BUDGET_BYTES = 20 * 1024 * 1024;
const EMAIL_MIME_PART_OVERHEAD_BYTES = 2048;

/**
 * Conservative wire-size estimate for one MIME attachment part: base64 data,
 * RFC-style line wrapping, part headers and a little filename/header growth.
 */
function estimateEmailMimeAttachmentBytes(att) {
  const rawBytes = Math.max(0, attachmentSize(att));
  const base64Bytes = 4 * Math.ceil(rawBytes / 3);
  const lineBreakBytes = 2 * Math.ceil(base64Bytes / 76);
  const filenameBytes = Buffer.byteLength(String(att?.name || 'file'), 'utf8');
  return base64Bytes + lineBreakBytes + EMAIL_MIME_PART_OVERHEAD_BYTES + (filenameBytes * 4);
}

/**
 * Whether this attachment should skip direct delivery and use link fallback.
 * @param {object} att
 * @param {'whatsapp'|'email'} platform
 */
function shouldDeliverAsLink(att, platform) {
  if (platform === PLATFORM.WHATSAPP) return shouldWhatsAppUseTempLink(att);
  if (platform === PLATFORM.EMAIL) {
    const emailAtt = toEmailAttachment(att);
    return attachmentSize(att) > EMAIL_DIRECT_MAX_BYTES
      || !emailAtt
      || !emailAtt.filename
      || !(emailAtt.content || emailAtt.path);
  }
  return false;
}

/**
 * Split attachments into direct-send vs link-fallback buckets.
 * @returns {{ direct: object[], linkOnly: object[] }}
 */
function partitionAttachments(attachments, platform) {
  const direct = [];
  const linkOnly = [];
  for (const att of attachments || []) {
    if (shouldDeliverAsLink(att, platform)) linkOnly.push(att);
    else direct.push(att);
  }
  return { direct, linkOnly };
}

/**
 * Send one attachment as WhatsApp MessageMedia via the provided poster.
 * One media per sendMessage (wwebjs limit). Optional sendOptions are merged
 * for flags such as sendAudioAsVoice (also set from att.sendAudioAsVoice).
 * @param {object} att
 * @param {(media: object, options: object) => Promise<void>} postMedia
 * @param {object} [sendOptions]
 */
async function sendWhatsAppAttachment(att, postMedia, sendOptions = {}) {
  const m = toWhatsAppMediaArgs(att);
  if (!m) {
    throw new Error(`Cannot convert attachment to WhatsApp media: ${att.name || 'unknown'}`);
  }
  const media = new MessageMedia(m.mimetype, m.base64, m.name);
  const options = { ...(sendOptions && typeof sendOptions === 'object' ? sendOptions : {}) };
  if (att.sendAudioAsVoice) options.sendAudioAsVoice = true;
  await postMedia(media, options);
}

export {
  PLATFORM,
  EMAIL_DIRECT_MAX_BYTES,
  EMAIL_MIME_ATTACHMENT_BUDGET_BYTES,
  estimateEmailMimeAttachmentBytes,
  partitionAttachments,
  sendWhatsAppAttachment
};

// src/utils/userIdentifier.js
//
// Resolves a WhatsApp user into a unified identity object containing the VIP
// record (if any), VIP status, Minecraft player status and the canonical
// taskFileId (memory, scheduled reminders, etc.).

import { findVipByWa, isAdmin  } from '../config/vips.js';
import { isMinecraftPlayer } from '../config/minecraftPlayers.js';
import constants from '../config/constants.js';

/**
 * Identifies a user and returns unified identity info.
 * @param {object} ctx - Message context
 * @param {string} ctx.userId - WhatsApp JID, or its bare number
 * @returns {{ vip: object|null, isVip: boolean, isAdmin: boolean, isMinecraftPlayer: boolean,
 *   taskFileId: string }}
 */
function identifyUser(ctx) {
  const jid = ctx.userId.includes('@') ? ctx.userId : ctx.userId + '@c.us';
  const vip = findVipByWa(jid);

  let taskFileId;
  if (vip) {
    taskFileId = constants.TASK_PREFIX_VIP + vip.name.toLowerCase().replace(/\s+/g, '_');
  } else {
    taskFileId = constants.TASK_PREFIX_WA + ctx.userId.replace('@c.us', '');
  }

  return {
    vip,
    isVip: vip !== null,
    isAdmin: isAdmin(vip),
    isMinecraftPlayer: isMinecraftPlayer(jid),
    taskFileId
  };
}

/**
 * Get the task file ID for a group WhatsApp chat.
 * @param {string} groupId - WhatsApp group JID (e.g., '123456789-1234567890@g.us')
 * @returns {string} Normalized group task file ID (e.g., 'group_123456789-1234567890')
 */
function getGroupTaskFileId(groupId) {
  return constants.TASK_PREFIX_GROUP + groupId.replace('@g.us', '');
}

export { identifyUser, getGroupTaskFileId
};

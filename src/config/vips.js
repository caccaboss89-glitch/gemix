// src/config/vips.js
//
// VIP list.
//
// The list is stored in src/data/members.json (gitignored).
// This module loads the VIPs at startup.
//
// It is also the only place the administrator is configured: the `admin` flag
// decides both what the model is told about the caller and who ADMIN_NAME
// names, so the two cannot disagree.
//
// If the VIP file is missing or invalid, the loader returns an empty list.
import fs from 'fs';
import path from 'path';
import constants from './constants.js';
import { createLogger } from '../utils/logger.js';

const { DATA_DIR } = constants;

const VIPS_FILE = path.join(DATA_DIR, 'members.json');

const log = createLogger('Vips');

function _validateVips(value) {
  const errors = [];
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, errors: ['members.json must contain a non-empty array.'], vips: [] };
  }
  const vips = [];
  value.forEach((vip, index) => {
    const prefix = `vips[${index}]`;
    const fields = [];
    if (!vip || typeof vip !== 'object' || Array.isArray(vip)) {
      errors.push(`${prefix} must be an object.`);
      return;
    }
    if (typeof vip.name !== 'string' || !vip.name.trim()) fields.push('name must be a non-empty string');
    if (!Array.isArray(vip.nicks) || vip.nicks.some(nick => typeof nick !== 'string' || !nick.trim())) {
      fields.push('nicks must be an array of non-empty strings');
    }
    if (typeof vip.email !== 'string' || !vip.email.trim()) fields.push('email must be a non-empty string');
    if (typeof vip.wa !== 'string' || !vip.wa.trim()) fields.push('wa must be a non-empty string');
    if (vip.admin !== undefined && typeof vip.admin !== 'boolean') {
      fields.push('admin must be boolean when present');
    }
    if (fields.length > 0) errors.push(`${prefix}: ${fields.join('; ')}.`);
    else vips.push(vip);
  });
  return { ok: errors.length === 0, errors, vips: errors.length === 0 ? vips : [] };
}

function _loadVips() {
  try {
    if (fs.existsSync(VIPS_FILE)) {
      const raw = fs.readFileSync(VIPS_FILE, 'utf-8');
      const parsed = JSON.parse(raw);

      const validation = _validateVips(parsed);
      if (validation.ok) {
        log.info(`Loaded ${validation.vips.length} VIP(s) from ${VIPS_FILE}`);
        return validation.vips;
      }
      log.error(`VIP file at ${VIPS_FILE} is invalid:\n${validation.errors.join('\n')}`);
      return [];
    }
  } catch (err) {
    log.error(`Failed to read VIP file at ${VIPS_FILE}: ${err.message}`);
  }

  log.error(
    `No VIP file found at ${VIPS_FILE}.\n` +
    'The VIP list must be provided in a JSON file (see src/data/members.json).'
  );

  return [];
}

const VIPS = _loadVips();

function _tokenizeName(name) {
  if (typeof name !== 'string') return [];
  return name.toLowerCase().trim().split(/\s+/).filter(Boolean);
}

/** Tokens used for flexible name lookup (legal name + WhatsApp nicks). */
function _vipSearchTokens(vip) {
  const tokens = new Set(_tokenizeName(vip.name));
  if (Array.isArray(vip.nicks)) {
    for (const nick of vip.nicks) {
      for (const t of _tokenizeName(nick)) {
        tokens.add(t);
        const stripped = t.replace(/\d+$/, '');
        if (stripped.length >= 3 && stripped !== t) tokens.add(stripped);
      }
    }
  }
  return [...tokens];
}

/**
 * Resolve a VIP by full name, surname, given name(s), or any token subset
 * (order-independent). Returns an ambiguity error when multiple VIPs share the
 * same matching token(s).
 *
 * @param {string} query
 * @returns {{ ok: true, vip: object } | { ok: false, error: string }}
 */
function resolveVipByName(query) {
  if (!query || typeof query !== 'string') {
    return { ok: false, error: 'VIP name is required.' };
  }
  const trimmed = query.trim();
  const qTokens = _tokenizeName(trimmed);
  if (qTokens.length === 0) {
    return { ok: false, error: 'VIP name is required.' };
  }

  const matches = VIPS.filter((m) => {
    const mTokens = _vipSearchTokens(m);
    return qTokens.every((t) => mTokens.includes(t));
  });

  if (matches.length === 0) {
    return { ok: false, error: `VIP "${trimmed}" not found.` };
  }
  if (matches.length > 1) {
    const names = matches.map((m) => m.name).join(', ');
    return {
      ok: false,
      error: `Multiple VIPs match "${trimmed}": ${names}. Specify a more precise name.`
    };
  }
  return { ok: true, vip: matches[0] };
}

/**
 * The administrator's name, read from the flag that grants the role.
 *
 * The role is singular by design: the prompts name one account owner. A second
 * holder is a mistake worth saying out loud, not worth refusing to start over.
 *
 * @returns {string} The holder's name, or an empty string if nobody holds it
 */
function _adminName() {
  const holders = VIPS.filter((m) => isAdmin(m));
  if (holders.length === 0) {
    log.warn(`No VIP has "admin": true in ${VIPS_FILE}, so nothing names the administrator.`);
    return '';
  }
  if (holders.length > 1) {
    log.warn(
      `${holders.length} VIPs have "admin": true (${holders.map((m) => m.name).join(', ')}); `
      + `treating ${holders[0].name} as the administrator.`
    );
  }
  return holders[0].name;
}

const ADMIN_NAME = _adminName();

/**
 * Find a VIP by WhatsApp JID.
 * @param {string} jid - WhatsApp JID (e.g., '390000000000@c.us')
 * @returns {object|null} The VIP object or null if not found
 */
function findVipByWa(jid) {
  const phone = jid.split('@')[0].split(':')[0];
  return VIPS.find(m => {
    if (typeof m.wa !== 'string' || !m.wa) return false;
    return m.wa.split('@')[0] === phone;
  }) || null;
}

/**
 * Find a VIP by email address (case-insensitive).
 * @param {string} email
 * @returns {object|null} The VIP object or null if not found
 */
function findVipByEmail(email) {
  if (!email || typeof email !== 'string') return null;
  const normalized = email.trim().toLowerCase();
  if (!normalized) return null;
  return VIPS.find(m => m.email && m.email.toLowerCase() === normalized) || null;
}

/**
 * Check if a VIP has admin privileges.
 * @param {object|null|undefined} vip - The VIP object
 * @returns {boolean} True if the VIP exists and has admin flag set to true
 */
function isAdmin(vip) {
  return vip?.admin === true;
}

/**
 * The administrator's role as the prompt names it, in one shape for both places
 * that name it: the <Vips> roster and the <Caller> line, where the label sits
 * inside a parenthesis after the VIP's name. It is lower case bar the proper
 * noun, so it reads as one item of that parenthesis rather than as a sentence
 * of its own.
 *
 * @param {object|null} vip - The VIP object
 * @returns {string} The label; empty when the VIP is not the administrator
 */
function formatRoleLabel(vip) {
  return isAdmin(vip) ? 'GemiX creator and administrator' : '';
}

export {
  VIPS,
  ADMIN_NAME,
  findVipByWa,
  findVipByEmail,
  resolveVipByName,
  isAdmin,
  formatRoleLabel,
  _validateVips
};

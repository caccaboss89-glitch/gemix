// src/tools/emailSender.js
//
// Tool directives: all tool-facing text is in English, uses no emojis, no XML
// wrappers, and results are returned as plain objects so the dispatcher
// serializes a fixed JSON `{ success, message?, error?, ... }` envelope.
//
// Direct email sender using nodemailer + Gmail.
// Credentials are loaded exclusively from centralized env.js (envConfig.BOT_EMAIL / envConfig.BOT_PASS).
// Tidies the spacing of subject and body before delivery.
// Used by the email recipient tool.

import nodemailer from 'nodemailer';
import envConfig from '../config/env.js';

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: envConfig.BOT_EMAIL,
    pass: envConfig.BOT_PASS
  }
});

/**
 * Collapse runs of spaces and tabs, drop them at the end of a line and trim the
 * whole text. Line breaks stay.
 * @param {string} text
 * @returns {string}
 */
function tidySpacing(text) {
  if (!text) return text;
  return text.replace(/[^\S\r\n]{2,}/g, ' ').replace(/[^\S\r\n]+\n/g, '\n').trim();
}

/**
 * Send email directly to a specific address.
 */
async function sendEmailDirect(toEmail, subject, body, attachments = []) {
  subject = tidySpacing(subject);
  body = tidySpacing(body);
  await transporter.sendMail({
    from: `GemiX <${envConfig.BOT_EMAIL}>`,
    to: toEmail,
    subject,
    html: body,
    attachments
  });
}

export { sendEmailDirect };

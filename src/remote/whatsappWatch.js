// src/remote/whatsappWatch.js
//
// The emergency remote's watch on GemiX: it asks GemiX's internal server
// whether WhatsApp is connected, and writes to the owner on Discord when it has
// not been for a while and when it is again. Being asked from outside, a GemiX
// that is dead, stuck or restarting for ever tells it by not answering.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { Routes } from 'discord-api-types/v10';
import { errorMessage } from './errorMessage.js';

/** How often GemiX is asked, and how long it gets to answer. */
const POLL_MS = 30 * 1000;
const PROBE_TIMEOUT_MS = 5 * 1000;
/** As long as GemiX gives a WhatsApp client to become ready: a restart or an update takes much less. */
const DOWN_AFTER_MS = 5 * 60 * 1000;
/** More than a round of the check GemiX makes on its browser, so that a client about to fail again does not count. */
const BACK_AFTER_MS = 2 * 60 * 1000;
/** The wait after a message Discord did not take. */
const RETRY_AFTER_MS = 10 * 60 * 1000;

/** What GemiX says of WhatsApp (whatsAppClientStatus in src/platforms/whatsapp/client.js). */
const STATUSES = ['ready', 'linking', 'connecting'];

/** The alert, by the last status read. */
const DOWN_TEXTS = {
  unreachable: 'Avviso: da almeno cinque minuti GemiX non risponde ai controlli del telecomando. Può essere fermo, '
    + 'bloccato o in riavvio continuo, e con ogni probabilità non risponde nemmeno su WhatsApp. '
    + 'I comandi del telecomando funzionano lo stesso.',
  linking: 'Avviso: da almeno cinque minuti GemiX non è collegato a WhatsApp. Aspetta di essere ricollegato dal '
    + 'telefono: il QR o il codice sono nel log di GemiX. I comandi del telecomando funzionano lo stesso.',
  connecting: 'Avviso: da almeno cinque minuti GemiX non è collegato a WhatsApp. Il programma è acceso ma non riesce '
    + 'a collegarsi. I comandi del telecomando funzionano lo stesso.'
};
const BACK_TEXT = 'GemiX è di nuovo collegato a WhatsApp.';

/**
 * Where GemiX's internal server is asked, on this same machine.
 * @param {string} bind - the address it listens on
 * @param {number} port
 */
function healthUrl(bind, port) {
  const address = ['0.0.0.0', '::'].includes(bind) ? '127.0.0.1' : bind;
  return `http://${net.isIPv6(address) ? `[${address}]` : address}:${port}/health`;
}

/** @returns {() => Promise<'ready'|'linking'|'connecting'|'unreachable'>} never rejects */
function createHealthProbe({ url, secret, timeoutMs }) {
  const headers = secret ? { 'x-notify-secret': secret } : {};
  return async function probe() {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      const { whatsapp } = await response.json();
      if (response.status === 200 && STATUSES.includes(whatsapp)) return whatsapp;
    } catch { /* no answer, or not one of GemiX's */ }
    return 'unreachable';
  };
}

/**
 * Private messages to the owner, over HTTP: they need no gateway. The nonce makes
 * Discord post once a message that `rest` sends again after losing the answer.
 * @returns {(text: string) => Promise<void>} rejects when Discord does not take the message
 */
function createOwnerNotifier({ rest, ownerId }) {
  return async function notify(text) {
    const { id } = await rest.post(Routes.userChannels(), { body: { recipient_id: ownerId } });
    await rest.post(Routes.channelMessages(id), {
      body: { content: text, nonce: randomBytes(12).toString('hex'), enforce_nonce: true }
    });
  };
}

/** Whether the owner has been alerted, kept in a file so that a remote that restarts does not alert again. */
function createWatchStore(file) {
  return {
    async load() {
      try {
        return { alerted: JSON.parse(await fs.readFile(file, 'utf8')).alerted === true };
      } catch (err) {
        if (err.code === 'ENOENT') return { alerted: false };
        throw err;
      }
    },
    async save({ alerted }) {
      const tempFile = `${file}.${process.pid}.tmp`;
      await fs.mkdir(path.dirname(file), { recursive: true });
      try {
        await fs.writeFile(tempFile, JSON.stringify({ alerted }), 'utf8');
        await fs.rename(tempFile, file);
      } catch (err) {
        await fs.rm(tempFile, { force: true });
        throw err;
      }
    }
  };
}

/**
 * The watch. It writes once when GemiX has been off WhatsApp for DOWN_AFTER_MS
 * without a break, and, only after that, once when it has been back for
 * BACK_AFTER_MS without a break.
 *
 * @param {object} opts
 * @param {() => Promise<string>} opts.probe - one of STATUSES, or 'unreachable'
 * @param {(text: string) => Promise<void>} opts.notify - rejects when the message is not delivered
 * @param {{ load: Function, save: Function }} opts.store - keeps `{ alerted }`
 * @param {() => number} opts.now - a clock in milliseconds
 * @param {object} opts.log
 * @returns {{ tick: () => Promise<void> }} `tick` makes one check and never rejects; during another, it does nothing
 */
function createWhatsAppWatch({ probe, notify, store, now, log }) {
  let alerted = null;
  let status = null;
  /** Since when GemiX has been ready, or has not. */
  let since = 0;
  let retryAt = -Infinity;
  let checking = false;

  async function loadAlerted() {
    try {
      return Boolean((await store.load())?.alerted);
    } catch (err) {
      log.warn(`Could not read whether the owner was alerted: ${errorMessage(err)}`);
      return false;
    }
  }

  async function saveAlerted() {
    try {
      await store.save({ alerted });
    } catch (err) {
      log.warn(`Could not save whether the owner was alerted: ${errorMessage(err)}`);
    }
  }

  async function readStatus() {
    const previous = status;
    try {
      status = await probe();
    } catch {
      status = 'unreachable';
    }
    if (status === previous) return;
    log.info(`WhatsApp status of GemiX: ${status}`);
    if (previous === null || previous === 'ready' || status === 'ready') since = now();
  }

  async function check() {
    alerted ??= await loadAlerted();
    await readStatus();
    const ready = status === 'ready';
    // An alert is owed while GemiX is off WhatsApp, the news of its return after an alert.
    const owed = ready === alerted;
    const lasted = now() - since >= (ready ? BACK_AFTER_MS : DOWN_AFTER_MS);
    if (!owed || !lasted || now() < retryAt) return;

    const what = ready ? 'that WhatsApp is back' : 'that WhatsApp is down';
    try {
      await notify(ready ? BACK_TEXT : DOWN_TEXTS[status]);
    } catch (err) {
      retryAt = now() + RETRY_AFTER_MS;
      const code = err?.code ? ` (code ${err.code})` : '';
      log.warn(`Could not tell the owner ${what}${code}: ${errorMessage(err)}`);
      return;
    }
    log.info(`Told the owner ${what}`);
    alerted = !alerted;
    await saveAlerted();
  }

  async function tick() {
    if (checking) return;
    checking = true;
    try {
      await check();
    } finally {
      checking = false;
    }
  }

  return { tick };
}

export {
  BACK_AFTER_MS,
  BACK_TEXT,
  DOWN_AFTER_MS,
  DOWN_TEXTS,
  POLL_MS,
  PROBE_TIMEOUT_MS,
  RETRY_AFTER_MS,
  createHealthProbe,
  createOwnerNotifier,
  createWatchStore,
  createWhatsAppWatch,
  healthUrl
};

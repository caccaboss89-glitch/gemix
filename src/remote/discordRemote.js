// src/remote/discordRemote.js
//
// The emergency remote's connection to Discord. It registers the commands and
// answers them over HTTP, and hears them from the gateway; from its sign-in on
// it also keeps the watch on GemiX's WhatsApp. It must outlive the troubles of
// the network: Discord ends it only by refusing the bot's token.
// Importing this module connects to nothing; scripts/discord-remote.js runs it.

import path from 'node:path';
import { REST } from '@discordjs/rest';
import { WebSocketManager, WebSocketShardEvents } from '@discordjs/ws';
import {
  GatewayCloseCodes,
  GatewayDispatchEvents,
  InteractionResponseType,
  MessageFlags,
  Routes
} from 'discord-api-types/v10';
import constants from '../config/constants.js';
import envConfig from '../config/env.js';
import { minecraft as controller } from '../minecraft/controller.js';
import { createLogger } from '../utils/logger.js';
import { errorMessage } from './errorMessage.js';
import { commandDefinitions, createInteractionHandler } from './remoteCommands.js';
import {
  POLL_MS,
  PROBE_TIMEOUT_MS,
  createHealthProbe,
  createOwnerNotifier,
  createWatchStore,
  createWhatsAppWatch,
  healthUrl
} from './whatsappWatch.js';

const log = createLogger('DiscordRemote');

/** How long a command may be waited for: an interaction can be answered for 15 minutes. */
const REPLY_BUDGET_MS = 12 * 60 * 1000;
/** How long an interaction is remembered, so that one delivered twice is served once: as long as it can be answered. */
const SEEN_FOR_MS = 15 * 60 * 1000;
/** The wait after a start-up call that failed, doubled each time up to the longest. */
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;
/** How long the gateway gets to close when the remote stops. */
const CLOSE_TIMEOUT_MS = 1_000;
/** The longest message Discord takes. */
const CONTENT_MAX_CHARS = 2_000;
/** Where the watch on WhatsApp keeps whether it has alerted the owner. */
const WATCH_FILE = path.join(constants.DATA_DIR, 'remoteWatch.json');

const TOKEN_REFUSED = 'Discord refused the bot token: check DISCORD_BOT_TOKEN in .env.';

/** What a text becomes on Discord: nobody is notified by a mention that ends up in it. */
function messageBody(content) {
  return { content: content.slice(0, CONTENT_MAX_CHARS), allowed_mentions: { parse: [] } };
}

/**
 * The `respond` of the interaction handler, over HTTP. The interaction's own
 * token authorizes these calls, so they go without the bot's: `rest` would
 * discard that one at a 401, which is how Discord answers for an interaction
 * that has expired. The repeats `rest` makes by itself cannot serve a command
 * late, because Discord takes a first answer only within three seconds.
 */
function createResponder(rest) {
  const answer = (interaction, type, data) => rest.post(
    Routes.interactionCallback(interaction.id, interaction.token),
    { body: { type, data }, auth: false }
  );
  const flags = ephemeral => (ephemeral ? MessageFlags.Ephemeral : 0);
  return {
    reply: (interaction, { content, ephemeral }) => answer(
      interaction,
      InteractionResponseType.ChannelMessageWithSource,
      { ...messageBody(content), flags: flags(ephemeral) }
    ),
    defer: (interaction, { ephemeral }) => answer(
      interaction,
      InteractionResponseType.DeferredChannelMessageWithSource,
      { flags: flags(ephemeral) }
    ),
    edit: (interaction, content) => rest.patch(
      Routes.webhookMessage(interaction.application_id, interaction.token),
      { body: messageBody(content), auth: false }
    )
  };
}

/** The watch on GemiX's WhatsApp. Its clock only runs forward: setting the machine's time raises no alert. */
function createOwnerWatch({ rest, ownerId }) {
  return createWhatsAppWatch({
    probe: createHealthProbe({
      url: healthUrl(envConfig.GEMIX_NOTIFY_BIND, envConfig.INTERNAL_SERVER_PORT),
      secret: envConfig.GEMIX_NOTIFY_SECRET,
      timeoutMs: PROBE_TIMEOUT_MS
    }),
    notify: createOwnerNotifier({ rest, ownerId }),
    store: createWatchStore(WATCH_FILE),
    now: () => performance.now(),
    log
  });
}

/**
 * The remote, not yet connected.
 *
 * Errors are logged through errorMessage() alone: those of Discord's libraries
 * carry the request they come from, with the interaction's token in it.
 *
 * @param {object} [deps] - replaceable in tests
 */
function createDiscordRemote({
  token = envConfig.DISCORD_BOT_TOKEN,
  ownerId = envConfig.DISCORD_OWNER_ID,
  minecraft = controller,
  rest = new REST().setToken(token),
  gateway = new WebSocketManager({ token, rest, intents: 0 }),
  watch = createOwnerWatch({ rest, ownerId }),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
} = {}) {
  const handle = createInteractionHandler({
    ownerId,
    minecraft,
    respond: createResponder(rest),
    replyBudgetMs: REPLY_BUDGET_MS
  });

  let watchTimer = null;

  /**
   * Watch GemiX's WhatsApp from now on. The timer does not keep the process
   * alive: a remote whose gateway has given up must end, to be started again.
   */
  function startWatch() {
    watchTimer = setInterval(() => void watch.tick(), POLL_MS);
    watchTimer.unref();
    void watch.tick();
  }

  /** Repeat a start-up call until it succeeds; it rejects only when the token is refused. */
  async function insist(what, call) {
    for (let wait = FIRST_RETRY_MS; ; wait = Math.min(wait * 2, MAX_RETRY_MS)) {
      try {
        return await call();
      } catch (err) {
        if (err.status === 401) throw new Error(TOKEN_REFUSED);
        log.warn(`${what} failed: ${errorMessage(err)}; trying again in ${wait / 1000}s`);
      }
      await sleep(wait);
    }
  }

  /** Serve the interactions the gateway delivers, each once. */
  function serveInteractions() {
    const seen = new Set();
    gateway.on(WebSocketShardEvents.Dispatch, ({ data: { t: event, d: interaction } }) => {
      if (event !== GatewayDispatchEvents.InteractionCreate || seen.has(interaction.id)) return;
      seen.add(interaction.id);
      setTimeout(() => seen.delete(interaction.id), SEEN_FOR_MS).unref();
      void handle(interaction);
    });
  }

  /**
   * Connect the gateway, which from then on reconnects by itself: a second
   * `connect()` would leave two connections receiving the same commands.
   * @returns {Promise<never>} rejects when the gateway refuses the token
   */
  function stayConnected() {
    // The gateway tries again every half second: a trouble is logged once until it is over.
    const reported = new Set();
    const report = (trouble) => {
      if (!reported.has(trouble)) log.warn(trouble);
      reported.add(trouble);
    };
    const connected = () => {
      reported.clear();
      log.info('Gateway connected');
    };
    gateway.on(WebSocketShardEvents.Ready, connected);
    gateway.on(WebSocketShardEvents.Resumed, connected);
    gateway.on(WebSocketShardEvents.Error, ({ error }) => report(`Gateway error: ${errorMessage(error)}`));
    return new Promise((resolve, reject) => {
      gateway.on(WebSocketShardEvents.Closed, ({ code }) => {
        report(`Gateway connection closed with code ${code}`);
        if (code === GatewayCloseCodes.AuthenticationFailed) reject(new Error(TOKEN_REFUSED));
      });
      gateway.connect().catch(err => report(`Gateway connection failed: ${errorMessage(err)}`));
    });
  }

  /**
   * Sign in, register the commands, start the watch and serve the commands.
   * @returns {Promise<never>} rejects when Discord refuses the bot's token, and only then
   */
  async function run() {
    const { id } = await insist('Signing in', () => rest.get(Routes.currentApplication()));
    await insist('Registering the commands', () => (
      rest.put(Routes.applicationCommands(id), { body: commandDefinitions() })
    ));
    log.info('Commands registered');
    startWatch();
    // connect() takes what it needs from this answer, and without a session left it would give up for good.
    await insist('Asking for the gateway', async () => {
      const { session_start_limit: limit } = await gateway.fetchGatewayInformation();
      if (limit.remaining < 1) throw new Error('no session starts left for now');
    });
    serveInteractions();
    return stayConnected();
  }

  /** End the watch and close the gateway, without waiting long for Discord to agree. */
  async function stop() {
    clearInterval(watchTimer);
    await Promise.race([gateway.destroy({ reason: 'The remote is stopping' }), sleep(CLOSE_TIMEOUT_MS)]);
  }

  return { run, stop };
}

export { createDiscordRemote };

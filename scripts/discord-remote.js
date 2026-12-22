/**
 * The emergency remote (src/remote): from Discord it turns the admin's PC and
 * its Minecraft server on and off when WhatsApp is down, for the one account of
 * DISCORD_OWNER_ID, and writes to that account when GemiX stays off WhatsApp.
 *
 * Runs as a process of its own, so that it works while GemiX is down, and from
 * the repository root, so that it reads the same .env.
 *
 *   node scripts/discord-remote.js
 */

import { declareProcessRole } from '../src/config/processRole.js';

// Static imports run before this line, so everything that reaches env.js is
// imported dynamically after it.
declareProcessRole('remote');

const { createDiscordRemote } = await import('../src/remote/discordRemote.js');
const { createLogger } = await import('../src/utils/logger.js');

const log = createLogger('DiscordRemote');
const remote = createDiscordRemote();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    log.info(`Stopping (${signal})`);
    remote.stop().finally(() => process.exit(0));
  });
}

for (const event of ['unhandledRejection', 'uncaughtException']) {
  process.on(event, (err) => {
    // The stack alone: the error itself may carry a request to Discord, tokens included.
    log.error(`${event}: ${err?.stack || err}`);
    process.exit(1);
  });
}

remote.run().catch((err) => {
  log.error(err.message);
  process.exit(1);
});

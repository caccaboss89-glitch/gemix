// src/remote/remoteCommands.js
//
// The commands of the emergency remote: what Discord shows of them, what each
// does with the Minecraft controller, and the Italian answers. Only the account
// whose ID is `ownerId` is obeyed; anyone else gets a refusal, whatever they send.

import {
  ApplicationCommandType,
  ApplicationIntegrationType,
  InteractionContextType,
  InteractionType
} from 'discord-api-types/v10';
import { AgentReplyError } from '../minecraft/agentClient.js';
import { MinecraftError, PHASE } from '../minecraft/controller.js';
import { createLogger } from '../utils/logger.js';
import { errorMessage } from './errorMessage.js';

const log = createLogger('RemoteCommands');

const NOT_THE_OWNER = 'Questo telecomando risponde solo al suo proprietario.';
const UNKNOWN_COMMAND = 'Comando non riconosciuto.';
const PC_OFF = 'Il PC è spento, quindi anche il server Minecraft.';
const PENDING = 'Ancora in corso: controlla tra poco con /stato.';
const NOT_ACKNOWLEDGED = 'Comando non eseguito: Discord non lo ha confermato in tempo. Riprova.';

const SERVER_STATES = {
  stopped: 'spento',
  running: 'acceso',
  starting: 'in avvio',
  stopping: 'in arresto'
};

const PROGRESS = {
  [PHASE.WAKING]: {
    started: 'Accendo il PC, ci vorrà qualche minuto...',
    joined: 'Il PC si sta già accendendo...'
  },
  [PHASE.STARTING]: {
    started: 'Avvio il server Minecraft...',
    joined: 'Il server Minecraft si sta già avviando...'
  }
};

/** The answers to the refusals of the controller and of the PC agent, by their code. */
const REFUSALS = {
  shutting_down: 'Il PC si sta spegnendo: aspetta che sia spento.',
  starting: 'Il server Minecraft si sta avviando: riprova quando è acceso.',
  waking: 'Il PC si sta accendendo: riprova quando è acceso.',
  stopping: 'Il server Minecraft si sta fermando: riprova tra poco.',
  pc_unreachable: 'Non riuscito: il PC non ha risposto entro cinque minuti dall\'accensione.',
  pc_lost: 'Non riuscito: il PC ha smesso di rispondere mentre il server si avviava.',
  server_failed: 'Non riuscito: il server Minecraft si è chiuso durante l\'avvio.',
  start_timeout: 'Non riuscito: il server Minecraft non è partito entro otto minuti.',
  stop_timeout: 'Non riuscito: il server Minecraft non si è fermato entro due minuti.',
  rcon_disabled: 'Non riuscito: RCON non è attivo in server.properties.'
};

function lines(...texts) {
  return texts.filter(Boolean).join('\n');
}

function addressLine({ address }) {
  return address && `Indirizzo: ${address}`;
}

function statusText({ pc, booting }) {
  if (!pc) return booting ? 'Il PC si sta accendendo.' : PC_OFF;
  if (pc.shuttingDown) return 'Il PC si sta spegnendo.';
  return lines(`Il PC è acceso. Il server Minecraft è ${SERVER_STATES[pc.server]}.`, pc.players, addressLine(pc));
}

function startText({ pending, pc }) {
  return pending ? PENDING : lines('Fatto: il server Minecraft è acceso.', addressLine(pc));
}

function stopText(pc) {
  if (!pc) return PC_OFF;
  return pc.shuttingDown
    ? 'Fatto: server Minecraft fermato. Il PC si sta spegnendo.'
    : 'Fatto: server Minecraft fermato, il PC resta acceso.';
}

function powerOnText({ pending, woken }) {
  if (pending) return PENDING;
  return woken ? 'Fatto: il PC è acceso.' : 'Il PC era già acceso.';
}

function shutdownText({ outcome, server }) {
  if (outcome === 'already_off') return 'Il PC era già spento.';
  return server === 'stopped'
    ? 'Fatto: il PC si sta spegnendo.'
    : 'Fatto: server Minecraft salvato e fermato, il PC si sta spegnendo.';
}

/**
 * The commands: `run` asks the controller, `text` puts its outcome into words.
 * `signal` aborts once the command has used up its reply budget: what can last
 * longer than that is left running and answered as pending.
 */
const COMMANDS = [
  {
    name: 'stato',
    description: 'Dice se il PC e il server Minecraft sono accesi.',
    run: minecraft => minecraft.status(),
    text: statusText
  },
  {
    name: 'server-accendi',
    description: 'Accende il PC se serve e avvia il server Minecraft.',
    // As the admin, the owner has no quiet hours; without a requester the PC shows no notice of who asked.
    run: (minecraft, { signal, onPhase }) => minecraft.start({ isAdmin: true, signal, onPhase }),
    text: startText
  },
  {
    name: 'server-spegni',
    description: 'Salva e ferma il server Minecraft; il PC resta acceso.',
    run: minecraft => minecraft.stopServer(),
    text: stopText
  },
  {
    name: 'pc-accendi',
    description: 'Accende il PC senza avviare il server Minecraft.',
    run: (minecraft, { signal }) => minecraft.powerOn({ signal }),
    text: powerOnText
  },
  {
    name: 'pc-spegni',
    description: 'Ferma il server Minecraft se è acceso e spegne il PC.',
    run: minecraft => minecraft.shutdown(),
    text: shutdownText
  }
];

/** The commands as Discord registers them: usable in private chats only, never in a server. */
function commandDefinitions() {
  return COMMANDS.map(({ name, description }) => ({
    name,
    description,
    type: ApplicationCommandType.ChatInput,
    integration_types: [ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall],
    contexts: [InteractionContextType.BotDM, InteractionContextType.PrivateChannel]
  }));
}

function failureText(err) {
  const message = errorMessage(err).replace(/\.$/, '');
  if (err instanceof MinecraftError || err instanceof AgentReplyError) {
    return REFUSALS[err.code] || `Non riuscito: ${message}.`;
  }
  return `Errore inatteso: ${message}.`;
}

/** Whether every account the interaction names, and at least one, is the owner's. */
function isFrom(ownerId, { user, member }) {
  const ids = [user, member?.user].filter(Boolean).map(({ id }) => id);
  return ids.length > 0 && ids.every(id => id === ownerId);
}

/**
 * @param {object} opts
 * @param {string} opts.ownerId - the Discord ID of the one account to obey
 * @param {object} opts.minecraft - the controller (src/minecraft/controller.js)
 * @param {object} opts.respond - how an interaction is answered; each rejects when Discord does not take it:
 *   `reply(interaction, { content, ephemeral })`, `defer(interaction, { ephemeral })` and, after a
 *   defer, `edit(interaction, content)`
 * @param {number} opts.replyBudgetMs - how long a command may be waited for before it is answered as pending
 * @returns {(interaction: object) => Promise<void>} serves one interaction as Discord sends it;
 *   settles once its last answer is out, and never rejects
 */
function createInteractionHandler({ ownerId, minecraft, respond, replyBudgetMs }) {
  if (!ownerId) throw new Error('The emergency remote needs the ID of the account it obeys.');

  async function replyOnly(interaction, content) {
    try {
      await respond.reply(interaction, { content, ephemeral: true });
    } catch (err) {
      log.warn(`Could not reply: ${errorMessage(err)}`);
    }
  }

  async function runCommand(command, onPhase) {
    try {
      const outcome = await command.run(minecraft, { signal: AbortSignal.timeout(replyBudgetMs), onPhase });
      return command.text(outcome);
    } catch (err) {
      log.warn(`/${command.name} failed: ${errorMessage(err)}`);
      return failureText(err);
    }
  }

  return async function handle(interaction) {
    if (!isFrom(ownerId, interaction)) {
      log.warn('Refused an interaction of another account');
      await replyOnly(interaction, NOT_THE_OWNER);
      return;
    }
    const command = interaction.type === InteractionType.ApplicationCommand
      && COMMANDS.find(({ name }) => name === interaction.data?.name);
    if (!command) {
      await replyOnly(interaction, UNKNOWN_COMMAND);
      return;
    }
    let shown = Promise.resolve();
    // One edit at a time, in order: a slow one for a phase must not land on top of the outcome.
    const show = (content) => {
      shown = shown
        .then(() => respond.edit(interaction, content))
        .catch(err => log.warn(`Could not show the answer to /${command.name}: ${errorMessage(err)}`));
      return shown;
    };
    try {
      await respond.defer(interaction, { ephemeral: interaction.context !== InteractionContextType.BotDM });
    } catch (err) {
      // Discord may have told the owner that the command got no answer: it must not take effect all the same.
      log.warn(`/${command.name} dropped, it could not be acknowledged: ${errorMessage(err)}`);
      // Or it took the acknowledgement and only its reply was lost: the owner would be left waiting for an outcome.
      await show(NOT_ACKNOWLEDGED);
      return;
    }
    log.info(`Serving /${command.name}`);
    const outcome = await runCommand(command, (phase, joined) => show(PROGRESS[phase][joined ? 'joined' : 'started']));
    await show(outcome);
  };
}

export { COMMANDS, commandDefinitions, createInteractionHandler };

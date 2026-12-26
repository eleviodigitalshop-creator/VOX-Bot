import {
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
  MessageFlags,
  StringSelectMenuBuilder,
} from 'discord.js';
import { createEmbed, successEmbed } from '../utils/embeds.js';
import {
  createTicket,
  closeTicket,
  claimTicket,
  updateTicketPriority,
  getUserTicketCount,
  unclaimTicket,
  reopenTicket,
  deleteTicket,
  generateTranscript,
} from '../services/ticket.js';
import { getGuildConfig } from '../services/config/guildConfig.js';
import { getTicketData } from '../utils/database.js';
import { logTicketEvent } from '../utils/ticket/ticketLogging.js';
import { logger } from '../utils/logger.js';
import { InteractionHelper } from '../utils/interactionHelper.js';
import { checkRateLimit } from '../utils/rateLimiter.js';
import {
  replyUserError,
  ErrorTypes,
  handleInteractionError,
  createError,
} from '../utils/errorHandler.js';
import { getTicketPermissionContext } from '../utils/ticket/ticketPermissions.js';

async function ensureGuildContext(interaction) {
  if (interaction.inGuild()) {
    return true;
  }

  if (!interaction.replied && !interaction.deferred) {
    await replyUserError(interaction, {
      type: ErrorTypes.UNKNOWN,
      message: 'This action can only be used in a server.',
    });
  }

  return false;
}

async function assertTicketPermission(
  interaction,
  client,
  actionLabel,
  options = {},
  timeoutMs = 2500
) {
  const { allowTicketCreator = false } = options;

  let context;
  try {
    const contextPromise = getTicketPermissionContext({ client, interaction });
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Timeout')), timeoutMs)
    );
    context = await Promise.race([contextPromise, timeoutPromise]);
  } catch (error) {
    if (error.message === 'Timeout') {
      throw createError(
        'Ticket permission timeout',
        ErrorTypes.RATE_LIMIT,
        'The permission check took too long. Please try again.'
      );
    }
    throw createError(
      'Ticket permission check failed',
      ErrorTypes.UNKNOWN,
      `Failed to check permissions: ${error.message}`
    );
  }

  if (!context.ticketData) {
    throw createError(
      'Not a ticket channel',
      ErrorTypes.VALIDATION,
      'This action can only be used in a valid ticket channel.'
    );
  }

  const allowed = allowTicketCreator ? context.canCloseTicket : context.canManageTicket;
  if (!allowed) {
    const permissionMessage = allowTicketCreator
      ? 'You must have **Manage Channels**, the configured **Ticket Staff Role**, or be the **ticket creator**.'
      : 'You must have **Manage Channels** or the configured **Ticket Staff Role**.';
    throw createError(
      'Ticket permission denied',
      ErrorTypes.PERMISSION,
      `${permissionMessage}\n\nYou cannot ${actionLabel}.`
    );
  }

  return context;
}

async function sendFallbackError(interaction, message, logLabel, error) {
  logger.error(logLabel, error);
  try {
    if (interaction.deferred) {
      await interaction.editReply({
        embeds: [createEmbed({ title: 'Error', description: message, color: 'error' })],
      });
    } else if (!interaction.replied) {
      await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message });
    }
  } catch (replyErr) {
    logger.warn('Failed to send fallback error reply:', replyErr);
  }
}

const createTicketHandler = {
  name: 'create_ticket',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const rateLimitKey = `${interaction.user.id}:create_ticket`;
      const allowed = await checkRateLimit(rateLimitKey, 3, 60000);
      if (!allowed) {
        await replyUserError(interaction, {
          type: ErrorTypes.RATE_LIMIT,
          message: 'You are creating tickets too quickly. Please wait a minute and try again.',
        });
        return;
      }

      const config = (await getGuildConfig(client, interaction.guildId)) || {};
      const maxTicketsPerUser = config.maxTicketsPerUser || 3;
      const currentTicketCount = await getUserTicketCount(interaction.guildId, interaction.user.id);

      if (currentTicketCount >= maxTicketsPerUser) {
        await replyUserError(interaction, {
          type: ErrorTypes.UNKNOWN,
          message: `You have reached the maximum number of open tickets (${maxTicketsPerUser}).\n\nPlease close your existing tickets before creating a new one.\n\n**Current Tickets:** ${currentTicketCount}/${maxTicketsPerUser}`,
        });
        return;
      }

      const menu = new StringSelectMenuBuilder()
        .setCustomId('ticket:open_select')
        .setPlaceholder('Alege categoria tichetului...')
        .addOptions(
          {
            label: 'Report Staff',
            value: 'report_staff',
            description: 'Confidențial — doar Admin / Owner',
            emoji: '🛡️',
          },
          {
            label: 'Report Member',
            value: 'report_member',
            description: 'Raportează un membru',
            emoji: '🚨',
          },
          {
            label: 'Partnerships',
            value: 'partnerships',
            description: 'Parteneriate și colaborări',
            emoji: '🤝',
          },
          {
            label: 'Întrebări',
            value: 'questions',
            description: 'Întrebări generale',
            emoji: '❓',
          }
        );

      await interaction.reply({
        content: 'Selectează categoria pentru tichet:',
        components: [new ActionRowBuilder().addComponents(menu)],
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      await sendFallbackError(
        interaction,
        'Could not open ticket category menu.',
        'Error creating ticket category menu:',
        error
      );
    }
  },
};

const createTicketModalHandler = {
  name: 'create_ticket_modal',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const deferSuccess = await InteractionHelper.safeDefer(interaction, {
        flags: MessageFlags.Ephemeral,
      });
      if (!deferSuccess) return;

      const reason = interaction.fields.getTextInputValue('reason');
      const config = (await getGuildConfig(client, interaction.guildId)) || {};
      const categoryId = config.ticketCategoryId || null;

      const { channel } = await createTicket(
        interaction.guild,
        interaction.member,
        categoryId,
        reason
      );
      await interaction.editReply({
        embeds: [
          successEmbed('Ticket Created', `Your ticket has been created in ${channel}!`),
        ],
      });
    } catch (error) {
      await handleInteractionError(interaction, error, {
        type: 'button',
        handler: 'ticket',
        customId: interaction.customId,
      });
    }
  },
};

const closeTicketHandler = {
  name: 'ticket_close',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      await assertTicketPermission(
        interaction,
        client,
        'close this ticket',
        { allowTicketCreator: true },
        2000
      );

      const modal = new ModalBuilder()
        .setCustomId('ticket_close_modal')
        .setTitle('Close Ticket');

      const reasonInput = new TextInputBuilder()
        .setCustomId('reason')
        .setLabel('Reason for closing (optional)')
        .setStyle(TextInputStyle.Paragraph)
        .setPlaceholder('Add an optional reason for closing this ticket...')
        .setRequired(false)
        .setMaxLength(1000);

      modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
      await interaction.showModal(modal);
    } catch (error) {
      await sendFallbackError(
        interaction,
        'Could not open ticket close form.',
        'Error closing ticket:',
        error
      );
    }
  },
};

const closeTicketModalHandler = {
  name: 'ticket_close_modal',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      await assertTicketPermission(
        interaction,
        client,
        'close this ticket',
        { allowTicketCreator: true },
        2000
      );

      const deferSuccess = await InteractionHelper.safeDefer(interaction, {
        flags: MessageFlags.Ephemeral,
      });
      if (!deferSuccess) return;

      const providedReason = interaction.fields.getTextInputValue('reason')?.trim();
      const reason = providedReason || 'Closed via ticket button without a specific reason.';

      await closeTicket(interaction.channel, interaction.user, reason);
      await interaction.editReply({
        embeds: [successEmbed('Ticket Closed', 'This ticket has been closed.')],
      });
    } catch (error) {
      await sendFallbackError(
        interaction,
        'An error occurred while closing the ticket.',
        'Error submitting close ticket modal:',
        error
      );
    }
  },
};

const claimTicketHandler = {
  name: 'ticket_claim',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      await assertTicketPermission(interaction, client, 'claim tickets', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, {
        flags: MessageFlags.Ephemeral,
      });
      if (!deferSuccess) return;

      await claimTicket(interaction.channel, interaction.user);
      await interaction.editReply({
        embeds: [successEmbed('Ticket Claimed', 'You have claimed this ticket.')],
      });
    } catch (error) {
      await sendFallbackError(
        interaction,
        'An error occurred while claiming the ticket.',
        'Error claiming ticket:',
        error
      );
    }
  },
};

const priorityTicketHandler = {
  name: 'ticket_priority',
  async execute(interaction, client, args) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      await assertTicketPermission(interaction, client, 'change ticket priority', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, {
        flags: MessageFlags.Ephemeral,
      });
      if (!deferSuccess) return;

      const priority = args?.[0];
      if (!priority) {
        await replyUserError(interaction, {
          type: ErrorTypes.VALIDATION,
          message: 'A priority value is required.',
        });
        return;
      }

      await updateTicketPriority(interaction.channel, interaction.user, priority);
      await interaction.editReply({
        embeds: [
          successEmbed(
            'Priority Updated',
            `Ticket priority set to **${priority.toUpperCase()}**.`
          ),
        ],
      });
    } catch (error) {
      await sendFallbackError(
        interaction,
        'An error occurred while updating the priority.',
        'Error updating ticket priority:',
        error
      );
    }
  },
};

const pinTicketHandler = {
  name: 'ticket_pin',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      await assertTicketPermission(interaction, client, 'pin tickets', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, {
        flags: MessageFlags.Ephemeral,
      });
      if (!deferSuccess) return;

      const channel = interaction.channel;
      const category = channel.parent;

      if (!category) {
        await replyUserError(interaction, {
          type: ErrorTypes.UNKNOWN,
          message: 'This ticket is not in a category.',
        });
        return;
      }

      const hasPingEmoji = channel.name.startsWith('📌');
      const newChannelName = hasPingEmoji
        ? channel.name.replace(/^📌\s*/, '')
        : `📌 ${channel.name}`;

      await channel.edit({
        name: newChannelName,
        position: hasPingEmoji ? 999 : 0,
      });

      await interaction.editReply({
        embeds: [
          createEmbed({
            title: hasPingEmoji ? '📌 Ticket Unpinned' : '📌 Ticket Pinned',
            description: hasPingEmoji
              ? 'This ticket has been unpinned and moved back to normal position.'
              : 'This ticket has been pinned to the top of the category.',
            color: hasPingEmoji ? 0x95a5a6 : 0x3498db,
          }),
        ],
      });

      logger.info(hasPingEmoji ? 'Ticket unpinned' : 'Ticket pinned', {
        guildId: interaction.guildId,
        channelId: channel.id,
        channelName: newChannelName,
        userId: interaction.user.id,
      });

      await logTicketEvent({
        client: interaction.client,
        guildId: interaction.guildId,
        event: {
          type: hasPingEmoji ? 'unpin' : 'pin',
          ticketId: channel.id,
          ticketNumber: channel.name.replace(/[^0-9]/g, ''),
          userId: interaction.user.id,
          executorId: interaction.user.id,
          metadata: {
            isPinned: !hasPingEmoji,
            newChannelName,
          },
        },
      });
    } catch (error) {
      await sendFallbackError(
        interaction,
        'Failed to pin/unpin the ticket.',
        'Error pinning/unpinning ticket:',
        error
      );
    }
  },
};

const unclaimTicketHandler = {
  name: 'ticket_unclaim',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      await assertTicketPermission(interaction, client, 'unclaim tickets', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, {
        flags: MessageFlags.Ephemeral,
      });
      if (!deferSuccess) return;

      await unclaimTicket(interaction.channel, interaction.member);
      await interaction.editReply({
        embeds: [successEmbed('Ticket Unclaimed', 'This ticket has been unclaimed.')],
      });
    } catch (error) {
      await sendFallbackError(
        interaction,
        'An error occurred while unclaiming the ticket.',
        'Error unclaiming ticket:',
        error
      );
    }
  },
};

const reopenTicketHandler = {
  name: 'ticket_reopen',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      await assertTicketPermission(interaction, client, 'reopen tickets', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, {
        flags: MessageFlags.Ephemeral,
      });
      if (!deferSuccess) return;

      const { openCategoryMoveFailed } = await reopenTicket(
        interaction.channel,
        interaction.member
      );
      let reopenMessage = 'This ticket has been reopened.';
      if (openCategoryMoveFailed) {
        reopenMessage += ' Note: Could not move the channel back to the open tickets category.';
      }
      await interaction.editReply({
        embeds: [successEmbed('Ticket Reopened', reopenMessage)],
      });
    } catch (error) {
      await sendFallbackError(
        interaction,
        'An error occurred while reopening the ticket.',
        'Error reopening ticket:',
        error
      );
    }
  },
};

const transcriptTicketHandler = {
  name: 'ticket_transcript',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const context = await assertTicketPermission(
        interaction,
        client,
        'generate transcripts',
        { allowTicketCreator: true },
        2000
      );

      const deferSuccess = await InteractionHelper.safeDefer(interaction, {
        flags: MessageFlags.Ephemeral,
      });
      if (!deferSuccess) return;

      const ticketData =
        context.ticketData ||
        (await getTicketData(interaction.guildId, interaction.channel.id).catch(() => null));

      const config = (await getGuildConfig(client, interaction.guildId)) || {};
      const isStaffReport = ticketData?.category === 'report_staff';

      const transcriptChannelId = isStaffReport
        ? config.staffReportLogChannelId ||
          config.staffReportLogsChannelId ||
          process.env.ADMIN_TICKETS_LOG_CHANNEL_ID ||
          null
        : config.ticketTranscriptChannelId ||
          process.env.TICKET_TRANSCRIPTS_CHANNEL_ID ||
          null;

      let targetChannel = transcriptChannelId
        ? interaction.guild.channels.cache.get(transcriptChannelId) ||
          (await interaction.guild.channels.fetch(transcriptChannelId).catch(() => null))
        : null;

      if (!targetChannel && !isStaffReport) {
        targetChannel =
          interaction.guild.channels.cache.find(
            (ch) => ch.isTextBased?.() && ch.name === 'transcripts'
          ) || null;
      }

      if (!targetChannel?.isTextBased?.()) {
        await interaction.editReply({
          embeds: [
            createEmbed({
              title: 'Canal lipsă',
              description: isStaffReport
                ? 'Canalul privat de log pentru `report_staff` nu este configurat.'
                : 'Setează canalul de transcripturi în `/ticket dashboard` (sau creează `#transcripts`).',
              color: 'error',
            }),
          ],
        });
        return;
      }

      const transcriptResult = await generateTranscript(interaction.channel, ticketData);
      if (!transcriptResult?.attachment) {
        await interaction.editReply({
          embeds: [
            createEmbed({
              title: 'Error',
              description: 'Nu am putut genera transcriptul.',
              color: 'error',
            }),
          ],
        });
        return;
      }

      await targetChannel.send({
        content: `📄 Transcript generat de ${interaction.user} pentru **${interaction.channel.name}** (${transcriptResult.messageCount} mesaje).`,
        files: [transcriptResult.attachment],
        allowedMentions: { parse: [] },
      });

      await interaction.editReply({
        embeds: [
          successEmbed(
            'Transcript trimis',
            `Transcriptul (${transcriptResult.messageCount} mesaje) a fost trimis în ${targetChannel}.`
          ),
        ],
      });
    } catch (error) {
      await sendFallbackError(
        interaction,
        'An error occurred while generating the transcript.',
        'Error generating ticket transcript:',
        error
      );
    }
  },
};

const deleteTicketHandler = {
  name: 'ticket_delete',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      await assertTicketPermission(interaction, client, 'delete tickets', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, {
        flags: MessageFlags.Ephemeral,
      });
      if (!deferSuccess) return;

      await deleteTicket(interaction.channel, interaction.member);
      await interaction.editReply({
        embeds: [successEmbed('Ticket Deleted', 'This ticket will be deleted shortly.')],
      });
    } catch (error) {
      await sendFallbackError(
        interaction,
        'An error occurred while deleting the ticket.',
        'Error deleting ticket:',
        error
      );
    }
  },
};

export default createTicketHandler;
export {
  createTicketModalHandler,
  closeTicketModalHandler,
  closeTicketHandler,
  claimTicketHandler,
  priorityTicketHandler,
  pinTicketHandler,
  unclaimTicketHandler,
  reopenTicketHandler,
  transcriptTicketHandler,
  deleteTicketHandler,
};

// ticket.js

import {
  ChannelType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
  AttachmentBuilder,
} from 'discord.js';
import { buildStandardLogEmbed, formatLogLine } from '../utils/logging/logEmbeds.js';
import { getGuildConfig } from './config/guildConfig.js';
import {
  getTicketData,
  saveTicketData,
  deleteTicketData,
  getOpenTicketCountForUser,
  incrementTicketCounter,
} from '../utils/database.js';
import { logger } from '../utils/logger.js';
import { createEmbed, errorEmbed } from '../utils/embeds.js';
import { logTicketEvent } from '../utils/ticket/ticketLogging.js';
import { createError, ErrorTypes } from '../utils/errorHandler.js';
import { ensureTypedServiceError, wrapServiceBoundary } from '../utils/serviceErrorBoundary.js';
import { PRIORITY_MAP } from '../utils/helpers.js';

const TICKET_CATEGORY_META = {
  report_staff: { prefix: 'staff-report', categoryEnv: 'TICKETS_STAFF_CATEGORY_ID' },
  report_member: { prefix: 'member-report', categoryEnv: 'TICKETS_MEMBER_CATEGORY_ID' },
  partnerships: { prefix: 'partnership', categoryEnv: 'TICKETS_PARTNERSHIPS_CATEGORY_ID' },
  questions: { prefix: 'question', categoryEnv: 'TICKETS_QUESTIONS_CATEGORY_ID' },
};

const TICKET_DELETE_DELAY_MS = 3000;
const TICKET_DELETE_DELAY_SECONDS = Math.floor(TICKET_DELETE_DELAY_MS / 1000);
const TICKET_SERVICE = 'ticketService';

function resolveTicketNumber(ticketData, fallback = null) {
  return (
    ticketData?.ticketNumber ??
    ticketData?.data?.ticketNumber ??
    fallback ??
    ticketData?.id ??
    null
  );
}

function ticketUserError(message, userMessage, type = ErrorTypes.VALIDATION, context = {}) {
  throw createError(message, type, userMessage, { service: TICKET_SERVICE, ...context });
}

function requireTicket(ticketData, channel) {
  if (!ticketData) {
    ticketUserError(
      'Not a ticket channel',
      'This is not a ticket channel.',
      ErrorTypes.VALIDATION,
      { channelId: channel?.id, guildId: channel?.guild?.id }
    );
  }
  return ticketData;
}

function rethrowTicketError(error, operation, userMessage, context = {}) {
  throw ensureTypedServiceError(error, {
    service: TICKET_SERVICE,
    operation,
    message: `Ticket operation failed: ${operation}`,
    userMessage,
    context,
  });
}

function buildTicketControlRow({ claimedBy = null } = {}) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('ticket_claim')
      .setLabel(claimedBy ? 'Claimed' : 'Claim')
      .setStyle(claimedBy ? ButtonStyle.Secondary : ButtonStyle.Primary)
      .setEmoji('🙋')
      .setDisabled(!!claimedBy),
    new ButtonBuilder()
      .setCustomId('ticket_pin')
      .setLabel('Pin')
      .setStyle(ButtonStyle.Secondary)
      .setEmoji('📌'),
    new ButtonBuilder()
      .setCustomId('ticket_close')
      .setLabel('Close')
      .setStyle(ButtonStyle.Danger)
      .setEmoji('🔒'),
  );
}

export const getUserTicketCount = wrapServiceBoundary(
  async function getUserTicketCount(guildId, userId) {
    return await getOpenTicketCountForUser(guildId, userId);
  },
  {
    service: TICKET_SERVICE,
    operation: 'getUserTicketCount',
    userMessage: 'Failed to count open tickets.',
    context: {},
  }
);

export async function createTicket(
  guild,
  member,
  categoryId,
  reason = 'No reason provided',
  priority = 'none',
  ticketCategory = null
) {
  try {
    const config = await getGuildConfig(guild.client, guild.id);
    const ticketConfig = config.tickets || {};

    const maxTicketsPerUser = config.maxTicketsPerUser ?? 3;
    const currentTicketCount = await getUserTicketCount(guild.id, member.id);

    if (currentTicketCount >= maxTicketsPerUser) {
      ticketUserError(
        `Max open tickets reached for ${member.id}`,
        `You have reached the maximum number of open tickets (${maxTicketsPerUser}). Please close your existing tickets before creating a new one.`,
        ErrorTypes.VALIDATION,
        { guildId: guild.id, userId: member.id, operation: 'createTicket' }
      );
    }

    const categoryMeta = TICKET_CATEGORY_META[ticketCategory] || null;
    const envCategoryId = categoryMeta?.categoryEnv ? process.env[categoryMeta.categoryEnv] : null;
    const effectiveCategoryId = categoryId || envCategoryId || null;

    let category = effectiveCategoryId
      ? guild.channels.cache.get(effectiveCategoryId) ||
        (await guild.channels.fetch(effectiveCategoryId).catch(() => null))
      : guild.channels.cache.find(
          (c) =>
            c.type === ChannelType.GuildCategory &&
            c.name.toLowerCase().includes('tickets')
        );

    if (!category && !effectiveCategoryId) {
      category = await guild.channels.create({
        name: 'Tickets',
        type: ChannelType.GuildCategory,
        permissionOverwrites: [
          {
            id: guild.id,
            deny: [PermissionFlagsBits.ViewChannel],
          },
        ],
      });
    }

    const ticketNumber =
      typeof incrementTicketCounter === 'function'
        ? await incrementTicketCounter(guild.id)
        : Date.now();

    const baseName = categoryMeta
      ? `${categoryMeta.prefix}-${ticketNumber}`
      : `ticket-${ticketNumber}`;
    let channelName = baseName;

    if (priority !== 'none') {
      const priorityInfo = PRIORITY_MAP[priority];
      if (priorityInfo) {
        channelName = `${priorityInfo.emoji} ${channelName}`;
      }
    }

    const channel = await guild.channels.create({
      name: channelName,
      type: ChannelType.GuildText,
      parent: category?.id,
      permissionOverwrites: [
        {
          id: guild.id,
          deny: [PermissionFlagsBits.ViewChannel],
        },
        {
          id: member.id,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.AttachFiles,
            PermissionFlagsBits.ReadMessageHistory,
          ],
        },
        ...(config.ticketStaffRoleId
          ? [
              {
                id: config.ticketStaffRoleId,
                allow: [
                  PermissionFlagsBits.ViewChannel,
                  PermissionFlagsBits.SendMessages,
                  PermissionFlagsBits.AttachFiles,
                  PermissionFlagsBits.ReadMessageHistory,
                ],
              },
            ]
          : []),
      ],
    });

    const ticketData = {
      id: channel.id,
      ticketNumber,
      userId: member.id,
      guildId: guild.id,
      category: ticketCategory || null,
      createdAt: new Date().toISOString(),
      status: 'open',
      claimedBy: null,
      priority: priority || 'none',
      reason,
    };

    await saveTicketData(guild.id, channel.id, ticketData);

    const priorityInfo = PRIORITY_MAP[priority] || PRIORITY_MAP.none;

    const embed = createEmbed({
      title: `Ticket #${ticketNumber}`,
      description: `${member.toString()}, thanks for creating a ticket!\n\n**Reason:** ${reason}\n**Priority:** ${priorityInfo.emoji} ${priorityInfo.label}`,
      color: priorityInfo.color,
      fields: [
        { name: 'Status', value: '🟢 Open', inline: true },
        { name: 'Claimed By', value: 'Not claimed', inline: true },
        { name: 'Created', value: `<t:${Math.floor(Date.now() / 1000)}:R>`, inline: true },
      ],
    });

    const row = buildTicketControlRow();

    if (ticketConfig.enablePriority) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId('ticket_priority:low')
          .setLabel('Low')
          .setStyle(ButtonStyle.Secondary)
          .setEmoji('🔵'),
        new ButtonBuilder()
          .setCustomId('ticket_priority:high')
          .setLabel('High')
          .setStyle(ButtonStyle.Danger)
          .setEmoji('🔴')
      );
    }

    const staffMention = config.ticketStaffRoleId ? ` <@&${config.ticketStaffRoleId}>` : '';
    const messageContent = `${member.toString()}${staffMention}`;

    const ticketMessage = await channel.send({
      content: messageContent,
      embeds: [embed],
      components: [row],
    });

    await ticketMessage.pin().catch(() => {});

    await logTicketEvent({
      client: guild.client,
      guildId: guild.id,
      event: {
        type: 'open',
        category: ticketCategory || undefined,
        ticketId: channel.id,
        ticketNumber,
        userId: member.id,
        executorId: member.id,
        reason,
        priority: priority || 'none',
        metadata: {
          channelId: channel.id,
          categoryName: category?.name || 'Default',
        },
      },
    });

    return { channel, ticketData };
  } catch (error) {
    rethrowTicketError(
      error,
      'createTicket',
      'Failed to create ticket. Please try again in a moment.',
      { guildId: guild?.id, userId: member?.id }
    );
  }
}

export async function closeTicket(channel, closer, reason = 'No reason provided') {
  try {
    const ticketData = requireTicket(
      await getTicketData(channel.guild.id, channel.id),
      channel
    );

    const config = await getGuildConfig(channel.client, channel.guild.id);
    const dmOnClose = config.dmOnClose !== false;
    const closedCategoryId = config.ticketClosedCategoryId || null;
    let movedToClosedCategory = false;

    ticketData.status = 'closed';
    ticketData.closedBy = closer.id;
    ticketData.closedAt = new Date().toISOString();
    ticketData.closeReason = reason;

    await saveTicketData(channel.guild.id, channel.id, ticketData);

    if (closedCategoryId && channel.parentId !== closedCategoryId) {
      const closedCategory =
        channel.guild.channels.cache.get(closedCategoryId) ||
        (await channel.guild.channels.fetch(closedCategoryId).catch(() => null));

      if (closedCategory?.type === ChannelType.GuildCategory) {
        try {
          await channel.setParent(closedCategoryId, { lockPermissions: false });
          movedToClosedCategory = true;
        } catch (moveError) {
          logger.warn(
            `Could not move ticket ${channel.id} to closed category ${closedCategoryId}: ${moveError.message}`
          );
        }
      } else {
        logger.warn(
          `Configured closed category is invalid for guild ${channel.guild.id}: ${closedCategoryId}`
        );
      }
    }

    if (dmOnClose) {
      try {
        const ticketCreator = await channel.client.users
          .fetch(ticketData.userId)
          .catch(() => null);
        if (ticketCreator) {
          const dmEmbed = createEmbed({
            title: '🎫 Your Ticket Has Been Closed',
            description: `Your ticket **${channel.name}** has been closed.\n\n**Reason:** ${reason}\n**Closed by:** ${closer.tag}\n**Closed at:** <t:${Math.floor(Date.now() / 1000)}:F>\n\nThank you for using our support system! If you have any further questions, feel free to create a new ticket.`,
            color: '#e74c3c',
            footer: { text: `Ticket ID: ${ticketData.id}` },
          });

          await ticketCreator.send({ embeds: [dmEmbed] });

          try {
            const feedbackEmbed = createEmbed({
              title: '⭐ How was your support experience?',
              description: `We'd love to know how we did with **${channel.name}**.\nSelect a rating below — it only takes a second!`,
              color: '#F1C40F',
              footer: { text: 'Your feedback helps us improve.' },
            });

            const base = `ticket_feedback:${channel.guild.id}:${channel.id}`;
            const starsRow = new ActionRowBuilder().addComponents(
              new ButtonBuilder().setCustomId(`${base}:1`).setLabel('⭐ 1').setStyle(ButtonStyle.Secondary),
              new ButtonBuilder().setCustomId(`${base}:2`).setLabel('⭐ 2').setStyle(ButtonStyle.Secondary),
              new ButtonBuilder().setCustomId(`${base}:3`).setLabel('⭐ 3').setStyle(ButtonStyle.Secondary),
              new ButtonBuilder().setCustomId(`${base}:4`).setLabel('⭐ 4').setStyle(ButtonStyle.Secondary),
              new ButtonBuilder().setCustomId(`${base}:5`).setLabel('⭐ 5').setStyle(ButtonStyle.Primary),
            );
            const declineRow = new ActionRowBuilder().addComponents(
              new ButtonBuilder()
                .setCustomId(`ticket_feedback_comment:${channel.guild.id}:${channel.id}`)
                .setLabel('✍️ Add Comment')
                .setStyle(ButtonStyle.Secondary),
              new ButtonBuilder()
                .setCustomId(`ticket_feedback_decline:${channel.guild.id}:${channel.id}`)
                .setLabel('❌ No thanks')
                .setStyle(ButtonStyle.Secondary),
            );

            await ticketCreator.send({
              embeds: [feedbackEmbed],
              components: [starsRow, declineRow],
            });
          } catch (feedbackError) {
            logger.warn(
              `Could not send feedback survey to ticket creator ${ticketData.userId}: ${feedbackError.message}`
            );
          }
        }
      } catch (dmError) {
        logger.warn(
          `Could not send DM to ticket creator ${ticketData.userId}: ${dmError.message}`
        );
      }
    }

    try {
      const user = await channel.guild.members.fetch(ticketData.userId).catch(() => null);
      const targetUser =
        user?.user || (await channel.client.users.fetch(ticketData.userId).catch(() => null));

      if (targetUser) {
        const overwrite = channel.permissionOverwrites.cache.get(ticketData.userId);
        if (overwrite) {
          await overwrite.edit({
            ViewChannel: false,
            SendMessages: false,
          });
        } else {
          await channel.permissionOverwrites.create(targetUser, {
            ViewChannel: false,
            SendMessages: false,
          });
        }
      }
    } catch (permError) {
      logger.warn(
        `Could not update user permissions for closed ticket: ${permError.message}`
      );
    }

    const messages = await channel.messages.fetch();
    const ticketMessage = messages.find(
      (m) => m.embeds.length > 0 && m.embeds[0].title?.startsWith('Ticket #')
    );

    if (ticketMessage) {
      const embed = ticketMessage.embeds[0];
      const statusField = embed.fields?.find((f) => f.name === 'Status');

      if (statusField) {
        statusField.value = '🔴 Closed';
      }

      const updatedEmbed = createEmbed({
        title: embed.title || 'Ticket',
        description: embed.description || 'Ticket discussion',
        color: '#e74c3c',
        fields: embed.fields || [],
        footer: embed.footer,
      });

      await ticketMessage.edit({
        embeds: [updatedEmbed],
        components: [],
      });
    }

    const closeEmbed = createEmbed({
      title: 'Ticket Closed',
      description: `This ticket has been closed by ${closer}.\n**Reason:** ${reason}${dmOnClose ? '\n\n📩 A DM has been sent to the ticket creator.' : ''}`,
      color: '#e74c3c',
      footer: { text: `Ticket ID: ${ticketData.id}` },
    });

    const controlRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('ticket_reopen')
        .setLabel('Reopen Ticket')
        .setStyle(ButtonStyle.Success)
        .setEmoji('🔓'),
      new ButtonBuilder()
        .setCustomId('ticket_delete')
        .setLabel('Delete Ticket')
        .setStyle(ButtonStyle.Danger)
        .setEmoji('🗑️')
    );

    await channel.send({ embeds: [closeEmbed], components: [controlRow] });

    const ticketNumber = resolveTicketNumber(ticketData);

    await logTicketEvent({
      client: channel.client,
      guildId: channel.guild.id,
      event: {
        type: 'close',
        category: ticketData.category || undefined,
        ticketId: channel.id,
        ticketNumber,
        userId: ticketData.userId,
        executorId: closer.id,
        reason,
        metadata: {
          dmSent: dmOnClose,
          closedAt: ticketData.closedAt,
          movedToClosedCategory,
        },
      },
    });

    return ticketData;
  } catch (error) {
    rethrowTicketError(
      error,
      'closeTicket',
      'Failed to close ticket. Please try again in a moment.',
      { guildId: channel?.guild?.id, channelId: channel?.id, closerId: closer?.id }
    );
  }
}

export async function claimTicket(channel, claimer) {
  try {
    const ticketData = requireTicket(
      await getTicketData(channel.guild.id, channel.id),
      channel
    );

    if (ticketData.claimedBy) {
      ticketUserError(
        'Ticket already claimed',
        `This ticket is already claimed by <@${ticketData.claimedBy}>`,
        ErrorTypes.VALIDATION,
        { channelId: channel.id, claimedBy: ticketData.claimedBy, operation: 'claimTicket' }
      );
    }

    ticketData.claimedBy = claimer.id;
    ticketData.claimedAt = new Date().toISOString();

    await saveTicketData(channel.guild.id, channel.id, ticketData);

    const messages = await channel.messages.fetch();
    const ticketMessage = messages.find(
      (m) => m.embeds.length > 0 && m.embeds[0].title?.startsWith('Ticket #')
    );

    if (ticketMessage) {
      const embed = ticketMessage.embeds[0];
      const claimedField = embed.fields?.find((f) => f.name === 'Claimed By');

      if (claimedField) {
        claimedField.value = claimer.toString();
      }

      const row = buildTicketControlRow({ claimedBy: claimer.id });

      await ticketMessage.edit({
        embeds: [embed],
        components: [row],
      });
    }

    const claimEmbed = createEmbed({
      title: 'Ticket Claimed',
      description: `🎉 ${claimer} has claimed this ticket!`,
      color: '#2ecc71',
    });

    const unclaimRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('ticket_unclaim')
        .setLabel('Unclaim')
        .setStyle(ButtonStyle.Secondary)
        .setEmoji('🔓')
    );

    const claimStatusMessage = messages.find(
      (m) =>
        m.embeds.length > 0 &&
        (m.embeds[0].title === 'Ticket Claimed' || m.embeds[0].title === 'Ticket Unclaimed')
    );

    if (claimStatusMessage) {
      await claimStatusMessage.edit({ embeds: [claimEmbed], components: [unclaimRow] });
    } else {
      await channel.send({ embeds: [claimEmbed], components: [unclaimRow] });
    }

    const ticketNumber = resolveTicketNumber(ticketData);

    await logTicketEvent({
      client: channel.client,
      guildId: channel.guild.id,
      event: {
        type: 'claim',
        category: ticketData.category || undefined,
        ticketId: channel.id,
        ticketNumber,
        userId: ticketData.userId,
        executorId: claimer.id,
        metadata: {
          claimedAt: ticketData.claimedAt,
        },
      },
    });

    return ticketData;
  } catch (error) {
    rethrowTicketError(
      error,
      'claimTicket',
      'Failed to claim ticket. Please try again in a moment.',
      { guildId: channel?.guild?.id, channelId: channel?.id, claimerId: claimer?.id }
    );
  }
}

export async function unclaimTicket(channel, unclaimer) {
  try {
    const ticketData = requireTicket(
      await getTicketData(channel.guild.id, channel.id),
      channel
    );

    if (!ticketData.claimedBy) {
      ticketUserError(
        'Ticket not claimed',
        'This ticket is not currently claimed.',
        ErrorTypes.VALIDATION,
        { channelId: channel.id, operation: 'unclaimTicket' }
      );
    }

    ticketData.claimedBy = null;
    ticketData.claimedAt = null;

    await saveTicketData(channel.guild.id, channel.id, ticketData);

    const messages = await channel.messages.fetch();
    const ticketMessage = messages.find(
      (m) => m.embeds.length > 0 && m.embeds[0].title?.startsWith('Ticket #')
    );

    if (ticketMessage) {
      const embed = ticketMessage.embeds[0];
      const claimedField = embed.fields?.find((f) => f.name === 'Claimed By');
      if (claimedField) {
        claimedField.value = 'Not claimed';
      }

      const row = buildTicketControlRow({ claimedBy: null });
      await ticketMessage.edit({
        embeds: [embed],
        components: [row],
      });
    }

    const unclaimEmbed = createEmbed({
      title: 'Ticket Unclaimed',
      description: `🔓 ${unclaimer} has unclaimed this ticket.`,
      color: '#f39c12',
    });

    const claimStatusMessage = messages.find(
      (m) =>
        m.embeds.length > 0 &&
        (m.embeds[0].title === 'Ticket Claimed' || m.embeds[0].title === 'Ticket Unclaimed')
    );

    if (claimStatusMessage) {
      await claimStatusMessage.edit({ embeds: [unclaimEmbed], components: [] });
    } else {
      await channel.send({ embeds: [unclaimEmbed] });
    }

    const ticketNumber = resolveTicketNumber(ticketData);

    await logTicketEvent({
      client: channel.client,
      guildId: channel.guild.id,
      event: {
        type: 'unclaim',
        category: ticketData.category || undefined,
        ticketId: channel.id,
        ticketNumber,
        userId: ticketData.userId,
        executorId: unclaimer.id,
      },
    });

    return ticketData;
  } catch (error) {
    rethrowTicketError(
      error,
      'unclaimTicket',
      'Failed to unclaim ticket. Please try again in a moment.',
      { guildId: channel?.guild?.id, channelId: channel?.id, unclaimerId: unclaimer?.id }
    );
  }
}

export async function reopenTicket(channel, reopener) {
  try {
    const ticketData = requireTicket(
      await getTicketData(channel.guild.id, channel.id),
      channel
    );

    if (ticketData.status !== 'closed') {
      ticketUserError(
        'Ticket not closed',
        'This ticket is not currently closed.',
        ErrorTypes.VALIDATION,
        { channelId: channel.id, operation: 'reopenTicket' }
      );
    }

    const config = await getGuildConfig(channel.client, channel.guild.id);
    const openCategoryId = config.ticketCategoryId || null;
    let movedToOpenCategory = false;
    let openCategoryMoveFailed = false;

    ticketData.status = 'open';
    ticketData.closedBy = null;
    ticketData.closedAt = null;
    ticketData.closeReason = null;

    await saveTicketData(channel.guild.id, channel.id, ticketData);

    if (openCategoryId && channel.parentId !== openCategoryId) {
      const openCategory =
        channel.guild.channels.cache.get(openCategoryId) ||
        (await channel.guild.channels.fetch(openCategoryId).catch(() => null));

      if (openCategory?.type === ChannelType.GuildCategory) {
        try {
          await channel.setParent(openCategoryId, { lockPermissions: false });
          movedToOpenCategory = true;
        } catch (moveError) {
          openCategoryMoveFailed = true;
          logger.warn(
            `Could not move reopened ticket ${channel.id} to open category ${openCategoryId}: ${moveError.message}`
          );
        }
      } else {
        openCategoryMoveFailed = true;
        logger.warn(
          `Configured open ticket category is invalid for guild ${channel.guild.id}: ${openCategoryId}`
        );
      }
    }

    try {
      const user = await channel.guild.members.fetch(ticketData.userId).catch(() => null);
      if (user) {
        await channel.permissionOverwrites.create(user, {
          ViewChannel: true,
          SendMessages: true,
          ReadMessageHistory: true,
          AttachFiles: true,
        });
      }
    } catch (error) {
      logger.warn(`Could not restore access for user ${ticketData.userId}:`, error.message);
    }

    const messages = await channel.messages.fetch();
    const ticketMessage = messages.find(
      (m) => m.embeds.length > 0 && m.embeds[0].title?.startsWith('Ticket #')
    );

    if (ticketMessage) {
      const embed = ticketMessage.embeds[0];
      const statusField = embed.fields?.find((f) => f.name === 'Status');

      if (statusField) {
        statusField.value = '🟢 Open';
      }

      const row = buildTicketControlRow({ claimedBy: ticketData.claimedBy });

      await ticketMessage.edit({
        embeds: [embed],
        components: [row],
      });
    }

    const reopenEmbed = createEmbed({
      title: 'Ticket Reopened',
      description: `🔓 ${reopener} has reopened this ticket!`,
      color: '#2ecc71',
    });

    const closeStatusMessage = messages.find(
      (m) =>
        m.embeds.length > 0 &&
        m.embeds[0].title === 'Ticket Closed' &&
        m.components.length > 0 &&
        m.components[0].components.some((c) => c.customId === 'ticket_reopen')
    );

    if (closeStatusMessage) {
      await closeStatusMessage.edit({ embeds: [reopenEmbed], components: [] });
    } else {
      await channel.send({ embeds: [reopenEmbed] });
    }

    return { ticketData, movedToOpenCategory, openCategoryMoveFailed };
  } catch (error) {
    rethrowTicketError(
      error,
      'reopenTicket',
      'Failed to reopen ticket. Please try again in a moment.',
      { guildId: channel?.guild?.id, channelId: channel?.id, reopenerId: reopener?.id }
    );
  }
}

export async function updateTicketPriority(channel, updater, priority = 'none') {
  try {
    const ticketData = requireTicket(
      await getTicketData(channel.guild.id, channel.id),
      channel
    );

    const normalizedPriority = PRIORITY_MAP[priority] ? priority : 'none';
    const priorityInfo = PRIORITY_MAP[normalizedPriority] || PRIORITY_MAP.none;

    ticketData.priority = normalizedPriority;
    ticketData.priorityUpdatedBy = updater?.id || null;
    ticketData.priorityUpdatedAt = new Date().toISOString();

    await saveTicketData(channel.guild.id, channel.id, ticketData);

    const messages = await channel.messages.fetch();
    const ticketMessage = messages.find(
      (m) => m.embeds.length > 0 && m.embeds[0].title?.startsWith('Ticket #')
    );

    if (ticketMessage) {
      const embed = ticketMessage.embeds[0];
      const updatedDescription = embed.description
        ? embed.description.replace(
            /\*\*Priority:\*\*.*/m,
            `**Priority:** ${priorityInfo.emoji} ${priorityInfo.label}`
          )
        : `**Priority:** ${priorityInfo.emoji} ${priorityInfo.label}`;

      const updatedEmbed = createEmbed({
        title: embed.title || 'Ticket',
        description: updatedDescription,
        color: priorityInfo.color,
        fields: embed.fields || [],
        footer: embed.footer,
      });

      await ticketMessage.edit({
        embeds: [updatedEmbed],
        components: ticketMessage.components,
      });
    }

    const ticketNumber = resolveTicketNumber(ticketData);

    await logTicketEvent({
      client: channel.client,
      guildId: channel.guild.id,
      event: {
        type: 'priority',
        category: ticketData.category || undefined,
        ticketId: channel.id,
        ticketNumber,
        userId: ticketData.userId,
        executorId: updater?.id,
        priority: normalizedPriority,
        metadata: {
          updatedAt: ticketData.priorityUpdatedAt,
        },
      },
    });

    return ticketData;
  } catch (error) {
    rethrowTicketError(
      error,
      'updateTicketPriority',
      'Failed to update ticket priority. Please try again in a moment.',
      { guildId: channel?.guild?.id, channelId: channel?.id, updaterId: updater?.id }
    );
  }
}

function escapeHtml(text) {
  if (!text) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

async function generateTranscript(channel) {
  try {
    logger.debug('Generating transcript for channel', {
      channelId: channel.id,
      channelName: channel.name,
    });

    const messages = [];
    let before = undefined;
    let batch;
    do {
      batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
      if (batch.size === 0) break;
      messages.push(...batch.values());
      before = batch.last()?.id;
    } while (batch.size === 100);

    messages.sort((a, b) => a.createdTimestamp - b.createdTimestamp);

    const rows = messages
      .map((msg) => {
        const ts = new Date(msg.createdTimestamp).toISOString().replace('T', ' ').slice(0, 19);
        const author = escapeHtml(msg.author?.tag ?? msg.author?.username ?? 'Unknown');
        const content = escapeHtml(
          msg.content || (msg.embeds.length ? '[embed]' : '[attachment]')
        );
        return `<tr><td class="ts">${ts}</td><td class="author">${author}</td><td class="msg">${content}</td></tr>`;
      })
      .join('\n');

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Transcript – #${escapeHtml(channel.name)}</title>
<style>
body{font-family:sans-serif;background:#36393f;color:#dcddde;margin:0;padding:16px}
h1{color:#fff;font-size:1.2rem;margin-bottom:8px}
table{width:100%;border-collapse:collapse;font-size:0.85rem}
th{background:#2f3136;color:#8e9297;padding:6px 8px;text-align:left;border-bottom:2px solid #202225}
td{padding:4px 8px;border-bottom:1px solid #40444b;vertical-align:top}
.ts{color:#72767d;white-space:nowrap;width:160px}
.author{color:#7289da;white-space:nowrap;width:160px}
.msg{word-break:break-word}
</style>
</head>
<body>
<h1>📜 Transcript – #${escapeHtml(channel.name)}</h1>
<p style="color:#72767d">${messages.length} message(s) exported on ${new Date().toUTCString()}</p>
<table>
<thead><tr><th>Timestamp (UTC)</th><th>Author</th><th>Message</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
</body>
</html>`;

    const buffer = Buffer.from(html, 'utf8');
    const attachment = new AttachmentBuilder(buffer, { name: `ticket-${channel.id}.html` });

    logger.info('✅ Successfully generated transcript', {
      channelId: channel.id,
      channelName: channel.name,
      messageCount: messages.length,
      size: buffer.length,
    });

    return attachment;
  } catch (error) {
    logger.error('❌ Failed to generate transcript:', {
      channelId: channel.id,
      channelName: channel.name,
      errorMessage: error.message,
      errorName: error.name,
      errorStack: error.stack,
    });
    return null;
  }
}

export async function deleteTicket(channel, deleter) {
  try {
    const ticketData = requireTicket(
      await getTicketData(channel.guild.id, channel.id),
      channel
    );

    const ticketNumber = resolveTicketNumber(ticketData);

    const deleteEmbed = createEmbed({
      title: 'Ticket Deleted',
      description: `🗑️ This ticket will be permanently deleted in ${TICKET_DELETE_DELAY_SECONDS} seconds.`,
      color: '#e74c3c',
      footer: { text: `Ticket ID: ${ticketData.id}` },
    });

    await channel.send({ embeds: [deleteEmbed] });

    await logTicketEvent({
      client: channel.client,
      guildId: channel.guild.id,
      event: {
        type: 'delete',
        category: ticketData.category || undefined,
        ticketId: channel.id,
        ticketNumber,
        userId: ticketData.userId,
        executorId: deleter.id,
        metadata: {
          deletedAt: new Date().toISOString(),
        },
      },
    });

    setTimeout(async () => {
      try {
        logger.debug('Starting ticket deletion process', {
          channelId: channel.id,
          ticketId: ticketData.id,
          ticketNumber,
        });

        let attachment = null;
        try {
          attachment = await generateTranscript(channel);
          if (attachment) {
            logger.info('Transcript generated successfully, attempting to send', {
              channelId: channel.id,
              ticketNumber,
            });
          } else {
            logger.warn('Transcript generation returned null', {
              channelId: channel.id,
              ticketNumber,
            });
          }
        } catch (transcriptError) {
          logger.error('Error during transcript generation', {
            channelId: channel.id,
            ticketNumber,
            error: transcriptError.message,
          });
        }

        if (attachment) {
          try {
            const guildConfig = await getGuildConfig(channel.client, channel.guild.id);
            const ticketCategory =
              ticketData?.category ||
              ticketData?.data?.category ||
              (channel.name?.startsWith('staff-report-') ? 'report_staff' : null);
            const isStaffReport = ticketCategory === 'report_staff';

            const targetChannelId = isStaffReport
              ? process.env.TICKETS_STAFF_TRANSCRIPTS_CHANNEL_ID ||
                process.env.TICKETS_ADMIN_LOG_CHANNEL_ID ||
                null
              : guildConfig.ticketTranscriptChannelId;

            if (!targetChannelId) {
              logger.warn(
                isStaffReport
                  ? 'No admin/staff transcript channel configured, skipping transcript send'
                  : 'No transcript channel configured, skipping transcript send',
                {
                  channelId: channel.id,
                  ticketNumber,
                  category: ticketCategory,
                }
              );
            } else {
              const transcriptChannel = await channel.client.channels
                .fetch(targetChannelId)
                .catch(() => null);

              if (!transcriptChannel) {
                logger.error('Could not fetch transcript channel', {
                  channelId: channel.id,
                  transcriptChannelId: targetChannelId,
                  category: ticketCategory,
                });
              } else if (!transcriptChannel.isSendable()) {
                logger.error('Transcript channel exists but is not sendable', {
                  channelId: channel.id,
                  transcriptChannelId: transcriptChannel.id,
                  category: ticketCategory,
                });
              } else {
                const displayNumber = resolveTicketNumber(ticketData, channel.id);
                const transcriptEmbed = buildStandardLogEmbed({
                  color: isStaffReport ? 0x991b1b : 0x3498db,
                  title: isStaffReport ? 'Staff Report Transcript' : 'Ticket Transcript',
                  description: [
                    formatLogLine('Ticket', `#${displayNumber}`),
                    formatLogLine('Channel', `#${channel.name}`),
                    ...(ticketCategory ? [formatLogLine('Category', ticketCategory)] : []),
                    formatLogLine('Generated', `<t:${Math.floor(Date.now() / 1000)}:F>`),
                  ].join('\n'),
                  footer: deleter?.username
                    ? { text: `Deleted by ${deleter.username}`, iconURL: deleter.displayAvatarURL?.() }
                    : undefined,
                  timestamp: true,
                });

                await transcriptChannel.send({
                  embeds: [transcriptEmbed],
                  files: [attachment],
                });

                logger.info('✅ Transcript sent successfully', {
                  channelId: channel.id,
                  ticketNumber,
                  transcriptChannelId: transcriptChannel.id,
                  category: ticketCategory,
                });
              }
            }
          } catch (sendError) {
            logger.error('Failed to send transcript to channel:', {
              channelId: channel.id,
              ticketNumber,
              error: sendError.message,
            });
          }
        }

        await deleteTicketData(channel.guild.id, channel.id);
        await channel.delete('Ticket deleted').catch((deleteError) => {
          logger.warn(`Failed to delete ticket channel ${channel.id}: ${deleteError.message}`);
        });
      } catch (timeoutError) {
        logger.error('Error during delayed ticket deletion:', {
          channelId: channel.id,
          error: timeoutError.message,
        });
      }
    }, TICKET_DELETE_DELAY_MS);

    return ticketData;
  } catch (error) {
    rethrowTicketError(
      error,
      'deleteTicket',
      'Failed to delete ticket. Please try again in a moment.',
      { guildId: channel?.guild?.id, channelId: channel?.id, deleterId: deleter?.id }
    );
  }
}

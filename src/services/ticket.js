// ticket.js

import {
  ChannelType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
  AttachmentBuilder,
} from 'discord.js';
import { getGuildConfig } from './config/guildConfig.js';
import {
  getTicketData,
  saveTicketData,
  deleteTicketData,
  getOpenTicketCountForUser,
  incrementTicketCounter,
} from '../utils/database.js';
import { logger } from '../utils/logger.js';
import { createEmbed } from '../utils/embeds.js';
import { logTicketEvent } from '../utils/ticket/ticketLogging.js';
import { createError, ErrorTypes } from '../utils/errorHandler.js';
import { ensureTypedServiceError, wrapServiceBoundary } from '../utils/serviceErrorBoundary.js';
import { PRIORITY_MAP } from '../utils/helpers.js';

const TICKET_CATEGORY_META = {
  report_staff: {
    prefix: 'staff-report',
    categoryEnv: 'TICKETS_STAFF_CATEGORY_ID',
    isolated: true,
  },
  report_member: {
    prefix: 'member-report',
    categoryEnv: 'TICKETS_MEMBER_CATEGORY_ID',
    isolated: false,
  },
  partnerships: {
    prefix: 'partnership',
    categoryEnv: 'TICKETS_PARTNERSHIPS_CATEGORY_ID',
    isolated: false,
  },
  questions: {
    prefix: 'question',
    categoryEnv: 'TICKETS_QUESTIONS_CATEGORY_ID',
    isolated: false,
  },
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
    const config = (await getGuildConfig(guild.client, guild.id)) || {};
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
    const isIsolated = Boolean(categoryMeta?.isolated);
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
        name: isIsolated ? 'Admin Tickets' : 'Tickets',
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

    const overwrites = [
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
    ];

    if (!isIsolated && config.ticketStaffRoleId) {
      overwrites.push({
        id: config.ticketStaffRoleId,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.AttachFiles,
          PermissionFlagsBits.ReadMessageHistory,
        ],
      });
    }

    const channel = await guild.channels.create({
      name: channelName.slice(0, 95),
      type: ChannelType.GuildText,
      parent: category?.id,
      permissionOverwrites: overwrites,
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
      color: isIsolated ? '#991b1b' : priorityInfo.color,
      fields: [
        { name: 'Status', value: '🟢 Open', inline: true },
        { name: 'Claimed By', value: 'Not claimed', inline: true },
        { name: 'Created', value: `<t:${Math.floor(Date.now() / 1000)}:R>`, inline: true },
      ],
    });

    const row = buildTicketControlRow();

    if (ticketConfig.enablePriority && !isIsolated) {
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

    const staffMention =
      !isIsolated && config.ticketStaffRoleId ? ` <@&${config.ticketStaffRoleId}>` : '';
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
          channelName: channel.name,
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

    const config = (await getGuildConfig(channel.client, channel.guild.id)) || {};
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
          channelName: channel.name,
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
          channelName: channel.name,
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
        metadata: {
          channelName: channel.name,
        },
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

    const config = (await getGuildConfig(channel.client, channel.guild.id)) || {};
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
          channelName: channel.name,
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

function getInitials(name) {
  const clean = String(name || '?').trim();
  return clean.slice(0, 2).toUpperCase();
}

export async function generateTranscript(channel, ticketData = null) {
  try {
    logger.debug('Generating HTML transcript for channel', {
      channelId: channel.id,
      channelName: channel.name,
    });

    const messages = [];
    let before;
    let batch;
    do {
      batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
      if (batch.size === 0) break;
      messages.push(...batch.values());
      before = batch.last()?.id;
    } while (batch.size === 100);

    messages.sort((a, b) => a.createdTimestamp - b.createdTimestamp);

    const rawNum = resolveTicketNumber(ticketData);
    const paddedNum =
      rawNum !== undefined && rawNum !== null && String(rawNum).trim() !== ''
        ? String(rawNum).padStart(4, '0')
        : null;
    const ticketNum = paddedNum ? `#${paddedNum}` : channel.name;
    const category = escapeHtml(ticketData?.category || 'general');
    const isStaffReport = ticketData?.category === 'report_staff';
    const exportedAt = `${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`;

    const renderedMessages = messages
      .map((msg) => {
        const ts = `${new Date(msg.createdTimestamp).toISOString().replace('T', ' ').slice(0, 19)} UTC`;
        const authorName = msg.author?.tag ?? msg.author?.username ?? 'Unknown';
        const author = escapeHtml(authorName);
        const initials = escapeHtml(getInitials(authorName));
        const isBot = Boolean(msg.author?.bot);
        const dataType = isBot ? 'bot' : 'user';
        const avatarClass = isBot ? (isStaffReport ? 'avatar admin' : 'avatar bot') : 'avatar';

        const contentHtml = msg.content
          ? `<div class="msg-text">${escapeHtml(msg.content)}</div>`
          : '';

        const attachmentsHtml = msg.attachments.size
          ? `<div class="attachments">${[...msg.attachments.values()]
              .map(
                (a) =>
                  `<a class="att-link" href="${escapeHtml(a.url)}" target="_blank" rel="noopener">📎 ${escapeHtml(a.name)}</a>`
              )
              .join('')}</div>`
          : '';

        const embedsHtml = msg.embeds.length
          ? msg.embeds
              .map((emb) => {
                const title = emb.title ? `<div class="embed-title">${escapeHtml(emb.title)}</div>` : '';
                const desc = emb.description
                  ? `<div class="embed-desc">${escapeHtml(emb.description)}</div>`
                  : '';
                const fields = emb.fields?.length
                  ? `<div class="embed-fields">${emb.fields
                      .map(
                        (f) =>
                          `<div><div class="field-name">${escapeHtml(f.name)}</div><div class="field-val">${escapeHtml(f.value)}</div></div>`
                      )
                      .join('')}</div>`
                  : '';
                return `<div class="embed">${title}${desc}${fields}</div>`;
              })
              .join('')
          : '';

        return `
      <article class="msg" data-type="${dataType}">
        <div class="${avatarClass}">${initials}</div>
        <div class="msg-body">
          <div class="msg-header">
            <span class="author">${author}</span>
            ${isBot ? '<span class="tag">APP</span>' : ''}
            <span class="timestamp">${ts}</span>
          </div>
          ${contentHtml}
          ${attachmentsHtml}
          ${embedsHtml}
        </div>
      </article>`;
      })
      .join('\n');

    const html = `<!DOCTYPE html>
<html lang="ro">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Transcript ${escapeHtml(ticketNum)} — ${escapeHtml(channel.name)} | VOX-Bot</title>
  <style>
    :root {
      --bg-app: #1e1f22; --bg-sidebar: #2b2d31; --bg-chat: #313338;
      --bg-msg-hover: #2e3035; --border: #3f4147; --text-main: #dbdee1;
      --text-muted: #949ba4; --text-bright: #f2f3f5; --accent: #5865f2;
      --accent-soft: rgba(88, 101, 242, 0.16); --danger: #da373c;
      --danger-soft: rgba(218, 55, 60, 0.15);
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg-app); color: var(--text-main); font-family: var(--sans); }
    .topbar { position: sticky; top: 0; z-index: 10; display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 14px 24px; background: var(--bg-sidebar); border-bottom: 1px solid var(--border); flex-wrap: wrap; }
    .title { font-weight: 700; color: var(--text-bright); display: flex; gap: 10px; align-items: center; }
    .badge { font-size: 11px; padding: 3px 8px; border-radius: 999px; background: var(--danger-soft); color: #ff7b7f; text-transform: uppercase; }
    button, .filter-btn { font-family: inherit; font-size: 12.5px; font-weight: 600; color: var(--text-bright); background: #383a40; border: 1px solid #4e5058; border-radius: 6px; padding: 6px 12px; cursor: pointer; }
    button.primary { background: var(--accent); border-color: var(--accent); }
    .filter-btn.active { background: var(--accent-soft); border-color: var(--accent); color: #c9d0ff; }
    .container { max-width: 1020px; margin: 24px auto 56px; padding: 0 20px; }
    .meta-card { background: var(--bg-sidebar); border: 1px solid var(--border); border-radius: 10px; padding: 16px 20px; margin-bottom: 16px; display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
    .meta-card label { display: block; font-size: 11px; color: var(--text-muted); text-transform: uppercase; }
    .meta-card span { font-family: var(--mono); font-weight: 600; color: var(--text-bright); }
    .filters { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
    .search { margin-left: auto; min-width: 220px; background: var(--bg-sidebar); color: var(--text-bright); border: 1px solid var(--border); border-radius: 6px; padding: 6px 11px; font-size: 13px; }
    .chat-box { background: var(--bg-chat); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
    .msg { display: flex; gap: 14px; padding: 14px 20px; border-bottom: 1px solid rgba(255,255,255,.04); }
    .msg:last-child { border-bottom: none; }
    .msg:hover { background: var(--bg-msg-hover); }
    .avatar { width: 40px; height: 40px; border-radius: 50%; display: grid; place-items: center; font-weight: 700; color: #fff; background: var(--accent); flex-shrink: 0; }
    .avatar.bot { background: #4752c4; }
    .avatar.admin { background: #991b1b; }
    .msg-header { display: flex; gap: 8px; align-items: center; margin-bottom: 4px; flex-wrap: wrap; }
    .author { font-weight: 700; color: var(--text-bright); }
    .tag { font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 4px; background: var(--accent); color: #fff; }
    .timestamp { font-size: 11.5px; color: var(--text-muted); font-family: var(--mono); }
    .msg-text { white-space: pre-wrap; word-break: break-word; font-size: 14px; }
    .attachments { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
    .att-link { color: #00a8fc; font-size: 13px; text-decoration: none; background: var(--bg-sidebar); padding: 4px 8px; border-radius: 4px; border: 1px solid var(--border); }
    .embed { margin-top: 8px; max-width: 540px; background: var(--bg-sidebar); border-left: 4px solid var(--accent); border-radius: 4px; padding: 10px 14px; }
    .embed-title { font-weight: 700; color: var(--text-bright); margin-bottom: 4px; }
    .embed-desc { font-size: 13px; }
    .embed-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 8px; margin-top: 8px; }
    .field-name { font-size: 11px; color: var(--text-muted); text-transform: uppercase; }
    .field-val { font-size: 13px; color: var(--text-bright); }
    @media print { .topbar, .filters { display: none; } body { background: #fff; color: #111; } .chat-box, .meta-card { background: #fff; border-color: #ddd; } }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="title">
      <span># ${escapeHtml(channel.name)}</span>
      ${isStaffReport ? '<span class="badge">Report Staff • Izolat</span>' : ''}
    </div>
    <button class="primary" onclick="window.print()">Salvează / Printează PDF</button>
  </header>
  <main class="container">
    <section class="meta-card">
      <div><label>Tichet</label><span>${escapeHtml(ticketNum)}</span></div>
      <div><label>Categorie</label><span>${category}</span></div>
      <div><label>Mesaje</label><span>${messages.length}</span></div>
      <div><label>Exportat</label><span>${escapeHtml(exportedAt)}</span></div>
    </section>
    <div class="filters">
      <button class="filter-btn active" data-filter="all">Toate (${messages.length})</button>
      <button class="filter-btn" data-filter="user">Membru</button>
      <button class="filter-btn" data-filter="bot">Bot</button>
      <input id="search" class="search" type="search" placeholder="Caută în transcript..." />
    </div>
    <section class="chat-box">
      ${renderedMessages || '<div class="msg"><div class="msg-body">Nu există mesaje în acest tichet.</div></div>'}
    </section>
  </main>
  <script>
    const btns = document.querySelectorAll('.filter-btn');
    const search = document.getElementById('search');
    const msgs = [...document.querySelectorAll('.msg')];
    let filter = 'all';
    function update() {
      const q = search.value.trim().toLowerCase();
      msgs.forEach((m) => {
        const okType = filter === 'all' || m.dataset.type === filter;
        const okQuery = !q || m.textContent.toLowerCase().includes(q);
        m.style.display = okType && okQuery ? '' : 'none';
      });
    }
    btns.forEach((b) => b.addEventListener('click', () => {
      btns.forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      filter = b.dataset.filter;
      update();
    }));
    search.addEventListener('input', update);
  </script>
</body>
</html>`;

    const buffer = Buffer.from(html, 'utf8');
    const safeName = channel.name.replace(/[^a-zA-Z0-9_-]/g, '') || channel.id;
    const fileName = paddedNum
      ? `transcript-ticket-${paddedNum}.html`
      : `transcript-${safeName}.html`;
    const attachment = new AttachmentBuilder(buffer, { name: fileName });

    logger.info('✅ Successfully generated HTML transcript', {
      channelId: channel.id,
      channelName: channel.name,
      fileName,
      messageCount: messages.length,
      size: buffer.length,
    });

    return { attachment, messageCount: messages.length };
  } catch (error) {
    logger.error('❌ Failed to generate HTML transcript:', {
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
          channelName: channel.name,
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

        const transcriptResult = await generateTranscript(channel, ticketData).catch((err) => {
          logger.error('Error during transcript generation', {
            channelId: channel.id,
            ticketNumber,
            error: err?.message,
          });
          return null;
        });

        if (transcriptResult?.attachment) {
          await logTicketEvent({
            client: channel.client,
            guildId: channel.guild.id,
            event: {
              type: 'transcript',
              category: ticketData.category || undefined,
              ticketId: channel.id,
              ticketNumber,
              userId: ticketData.userId,
              executorId: deleter.id,
              reason: ticketData.closeReason || ticketData.reason || undefined,
              attachments: [transcriptResult.attachment],
              metadata: {
                messageCount: transcriptResult.messageCount,
                channelName: channel.name,
              },
            },
          });
        }

        await deleteTicketData(channel.guild.id, channel.id).catch((dbErr) => {
          logger.warn('Failed to delete ticket record from DB before channel delete', {
            channelId: channel.id,
            error: dbErr?.message,
          });
        });

        await channel.delete(`Ticket deleted by ${deleter.tag}`);
      } catch (deleteError) {
        logger.error('Failed to delete ticket channel after transcript', {
          channelId: channel.id,
          ticketNumber,
          error: deleteError?.message,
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

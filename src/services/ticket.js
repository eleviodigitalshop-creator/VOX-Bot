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

    const supportRoleId = config.ticketStaffRoleId || process.env.ROLE_SUPPORT_TEAM || null;
    const staffMention = !isIsolated && supportRoleId ? ` <@&${supportRoleId}>` : '';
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
    const ticketId = ticketData.id || channel.id;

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
            footer: { text: `Ticket ID: ${ticketId}` },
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
      footer: { text: `Ticket ID: ${ticketId}` },
    });

    const controlRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('ticket_reopen')
        .setLabel('Redeschide')
        .setStyle(ButtonStyle.Success)
        .setEmoji('🔓'),
      new ButtonBuilder()
        .setCustomId('ticket_transcript')
        .setLabel('Transcript')
        .setStyle(ButtonStyle.Primary)
        .setEmoji('📄'),
      new ButtonBuilder()
        .setCustomId('ticket_delete')
        .setLabel('Șterge definitiv')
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

function formatRoTimestamp(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function resolveDiscordMentions(raw, guild) {
  if (!raw) return '';
  let text = String(raw);

  const userIds = [...new Set([...text.matchAll(/<@!?(\d{17,20})>/g)].map((m) => m[1]))];
  for (const id of userIds) {
    const member =
      guild?.members?.cache?.get(id) ||
      (guild?.members?.fetch ? await guild.members.fetch(id).catch(() => null) : null);
    const user =
      member?.user ||
      guild?.client?.users?.cache?.get(id) ||
      (guild?.client?.users?.fetch ? await guild.client.users.fetch(id).catch(() => null) : null);
    const label = member?.displayName || user?.globalName || user?.username || 'user';
    text = text.replace(
      new RegExp(`<@!?${id}>`, 'g'),
      `[[MENTION_USER:${id}:${encodeURIComponent(label)}]]`
    );
  }

  const roleIds = [...new Set([...text.matchAll(/<@&(\d{17,20})>/g)].map((m) => m[1]))];
  for (const id of roleIds) {
    const role =
      guild?.roles?.cache?.get(id) ||
      (guild?.roles?.fetch ? await guild.roles.fetch(id).catch(() => null) : null);
    const label = role?.name || 'role';
    text = text.replace(
      new RegExp(`<@&${id}>`, 'g'),
      `[[MENTION_ROLE:${id}:${encodeURIComponent(label)}]]`
    );
  }

  return text;
}

function formatDiscordInline(raw) {
  if (!raw) return '';
  let html = escapeHtml(String(raw));

  html = html.replace(/```([\s\S]*?)```/g, (_, code) => {
    return `<div class="codeblock">${code.trim()}</div>`;
  });

  html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  html = html.replace(/\|\|([\s\S]+?)\|\|/g, '<span class="spoiler">$1</span>');

  html = html.replace(
    /\[\[MENTION_USER:(\d{17,20}):([^\]]+)\]\]/g,
    (_, id, encodedLabel) => {
      const label = escapeHtml(decodeURIComponent(encodedLabel));
      return `<span class="mention copyable" data-id="${id}" data-tip="ID: ${id} · apasă pentru copiere">@${label}</span>`;
    }
  );

  html = html.replace(
    /\[\[MENTION_ROLE:(\d{17,20}):([^\]]+)\]\]/g,
    (_, id, encodedLabel) => {
      const label = escapeHtml(decodeURIComponent(encodedLabel));
      return `<span class="mention copyable" data-id="${id}" data-tip="ID: ${id} · apasă pentru copiere">@${label}</span>`;
    }
  );

  html = html.replace(
    /&lt;@!?(\d{17,20})&gt;/g,
    '<span class="mention copyable" data-id="$1" data-tip="ID: $1 · apasă pentru copiere">@user</span>'
  );

  html = html.replace(
    /&lt;@&amp;(\d{17,20})&gt;/g,
    '<span class="mention copyable" data-id="$1" data-tip="ID: $1 · apasă pentru copiere">@role</span>'
  );

  html = html.replace(/^### (.+)$/gm, '<span class="md-h">$1</span>');
  html = html.replace(/^## (.+)$/gm, '<span class="md-h">$1</span>');
  html = html.replace(/^# (.+)$/gm, '<span class="md-h">$1</span>');

  html = html.replace(/\*\*([\s\S]+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\*(?!\*)([^*\n]+)\*/g, '<em>$1</em>');
  html = html.replace(/\n/g, '<br>');

  return html;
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
    const isStaffReport = ticketData?.category === 'report_staff';

    const guild = channel.guild;
    const guildName = guild?.name || 'Server';
    const openerId = ticketData?.userId || ticketData?.authorId || null;
    let openerName =
      ticketData?.authorTag ||
      ticketData?.authorName ||
      openerId ||
      'Nespecificat';

    if (openerId && guild) {
      const openerMember =
        guild.members?.cache?.get(openerId) ||
        (guild.members?.fetch ? await guild.members.fetch(openerId).catch(() => null) : null);
      if (openerMember) {
        openerName = openerMember.displayName || openerMember.user?.username || openerName;
      }
    }

    const categoryLabel = ticketData?.category || 'General';
    const reasonLabel =
      ticketData?.closeReason || ticketData?.reason || 'Nespecificat';
    const createdAtLabel = ticketData?.createdAt
      ? formatRoTimestamp(ticketData.createdAt)
      : 'Nespecificat';
    const statusLabel = ticketData?.status || 'closed';

    let prevAuthorId = null;
    let prevTime = 0;

    const renderedMessages = [];
    for (let idx = 0; idx < messages.length; idx++) {
      const msg = messages[idx];
      const authorId = msg.author?.id || 'unknown';
      const authorName =
        msg.member?.displayName ||
        msg.author?.globalName ||
        msg.author?.username ||
        'Unknown';
      const isBot = Boolean(msg.author?.bot);
      const avatarUrl =
        !isStaffReport && typeof msg.author?.displayAvatarURL === 'function'
          ? msg.author.displayAvatarURL({ extension: 'png', size: 64 })
          : '';
      const nameColor =
        msg.member?.displayHexColor && msg.member.displayHexColor !== '#000000'
          ? msg.member.displayHexColor
          : isBot
            ? '#fb923c'
            : '#22d3ee';

      const grouped =
        prevAuthorId === authorId &&
        msg.createdTimestamp - prevTime < 5 * 60 * 1000 &&
        msg.embeds.length === 0 &&
        msg.attachments.size === 0;

      prevAuthorId = authorId;
      prevTime = msg.createdTimestamp;

      const timeShort = formatRoTimestamp(msg.createdTimestamp).slice(11, 16);
      const bodyParts = [];

      if (msg.content) {
        const resolved = await resolveDiscordMentions(msg.content, guild);
        bodyParts.push(`<div class="text">${formatDiscordInline(resolved)}</div>`);
      }

      if (msg.attachments.size) {
        for (const att of msg.attachments.values()) {
          const isImg = /\.(png|jpe?g|gif|webp)(\?|$)/i.test(att.name || att.url || '');
          if (isImg) {
            bodyParts.push(
              `<img class="attachment" src="${escapeHtml(att.url)}" alt="${escapeHtml(att.name || 'attachment')}">`
            );
          } else {
            bodyParts.push(
              `<div class="attachment-file"><a href="${escapeHtml(att.url)}" target="_blank" rel="noopener">📎 ${escapeHtml(att.name || 'fișier')}</a></div>`
            );
          }
        }
      }

      if (msg.embeds.length) {
        for (const emb of msg.embeds) {
          const title = emb.title ? `<div class="embed-title">${escapeHtml(emb.title)}</div>` : '';
          const resolvedDesc = emb.description
            ? await resolveDiscordMentions(emb.description, guild)
            : '';
          const desc = resolvedDesc
            ? `<div class="embed-desc">${formatDiscordInline(resolvedDesc)}</div>`
            : '';
          bodyParts.push(`<div class="embed">${title}${desc}</div>`);
        }
      }

      const inner = bodyParts.join('') || '<div class="text muted">Fără conținut text</div>';

      if (grouped) {
        renderedMessages.push(
          `<div class="msg grouped" id="m${idx}"><time class="gutter-time" title="${escapeHtml(formatRoTimestamp(msg.createdTimestamp))}">${escapeHtml(timeShort)}</time><div class="body">${inner}</div></div>`
        );
      } else {
        const avatarEl = avatarUrl
          ? `<img class="avatar" src="${escapeHtml(avatarUrl)}" alt="">`
          : `<div class="avatar"></div>`;

        renderedMessages.push(
          `<div class="msg" id="m${idx}">${avatarEl}<div class="body"><div class="head"><span class="author copyable" data-id="${escapeHtml(authorId)}" data-tip="ID: ${escapeHtml(authorId)} · apasă pentru copiere" style="color:${escapeHtml(nameColor)}">${escapeHtml(authorName)}</span>${isBot ? '<span class="bot">BOT</span>' : ''}<span class="time">${escapeHtml(formatRoTimestamp(msg.createdTimestamp))}</span></div>${inner}</div></div>`
        );
      }
    }

    const watermarks = Array.from({ length: 9 }, () => '<span>TRANSCRIPT</span>').join('');

    const html = `<!DOCTYPE html>
<html lang="ro">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Transcript Ticket ${escapeHtml(ticketNum)}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 0 0 64px;
    background: #313338;
    color: #dbdee1;
    font-family: "gg sans", "Noto Sans", Helvetica, Arial, sans-serif;
    font-size: 16px;
    line-height: 1.375;
  }
  .wrap { max-width: 900px; margin: 0 auto; padding: 24px 16px 0; }
  .banner {
    background: #2b2d31;
    border: 1px solid #1e1f22;
    border-radius: 12px;
    padding: 20px 22px;
    margin-bottom: 20px;
  }
  .banner h1 { margin: 0 0 4px; font-size: 22px; color: #f2f3f5; }
  .banner p { margin: 0; color: #949ba4; font-size: 14px; }
  table { width: 100%; border-collapse: collapse; margin-top: 14px; }
  th { text-align: left; color: #949ba4; font-weight: 600; width: 130px; padding: 3px 0; vertical-align: top; }
  td { color: #dbdee1; padding: 3px 0; word-break: break-word; }
  .chat { padding-bottom: 24px; }
  .msg { display: grid; grid-template-columns: 40px 1fr; column-gap: 16px; padding: 2px 16px; margin: 0 -16px; }
  .msg:hover { background: #2e3035; }
  .msg .avatar { width: 40px; height: 40px; border-radius: 50%; background: #5865f2; margin-top: 2px; object-fit: cover; }
  .gutter-time { font-size: 11px; color: #949ba4; text-align: center; padding-top: 5px; opacity: 0; }
  .msg.grouped:hover .gutter-time { opacity: 1; }
  .body { min-width: 0; }
  .head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; padding-top: 2px; }
  .author { font-weight: 500; font-size: 16px; }
  .bot { background: #5865f2; color: #fff; font-size: 10px; font-weight: 700; border-radius: 4px; padding: 1px 4px; letter-spacing: .02em; position: relative; top: -1px; }
  .time { color: #949ba4; font-size: 12px; }
  .text { white-space: pre-wrap; overflow-wrap: anywhere; }
  .md-h { font-weight: 700; color: #f2f3f5; font-size: 17px; }
  .mention { background: rgba(88,101,242,.3); color: #dee0fc; border-radius: 3px; padding: 0 2px; font-weight: 500; }
  .copyable { position: relative; cursor: pointer; }
  .copyable::after {
    content: attr(data-tip);
    position: absolute;
    left: 0;
    bottom: 100%;
    transform: translateY(-6px);
    background: #111214;
    color: #f2f3f5;
    border: 1px solid #1e1f22;
    font-size: 12px;
    font-weight: 500;
    padding: 4px 8px;
    border-radius: 6px;
    white-space: nowrap;
    opacity: 0;
    pointer-events: none;
    transition: opacity .12s ease;
    z-index: 50;
  }
  .copyable:hover::after { opacity: 1; }
  .copyable.copied::after { opacity: 1; background: #248046; border-color: #248046; }
  code { background: #2b2d31; border-radius: 4px; padding: 1px 3px; font-family: Consolas, "Courier New", monospace; font-size: 14px; }
  .codeblock { background: #2b2d31; border: 1px solid #1e1f22; border-radius: 6px; padding: 8px 10px; margin: 4px 0; white-space: pre-wrap; font-family: Consolas, "Courier New", monospace; font-size: 13px; }
  .spoiler { background: #1e1f22; color: transparent; border-radius: 4px; padding: 0 2px; cursor: pointer; }
  .spoiler:hover { color: inherit; background: #2b2d31; }
  .muted { color: #949ba4; font-style: italic; }
  .attachment { max-width: 420px; max-height: 320px; border-radius: 8px; margin-top: 8px; display: block; }
  .attachment-file { margin-top: 8px; }
  .attachment-file a { color: #00a8fc; text-decoration: none; }
  .embed { margin-top: 8px; border-left: 4px solid #5865f2; background: #2b2d31; border-radius: 0 6px 6px 0; padding: 10px 14px; max-width: 520px; }
  .embed-title { font-weight: 600; color: #f2f3f5; margin-bottom: 4px; }
  .embed-desc { color: #dbdee1; }
  .watermark {
    position: fixed;
    inset: -25%;
    pointer-events: none;
    user-select: none;
    z-index: 9999;
    transform: rotate(-30deg);
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    grid-auto-rows: 1fr;
    place-items: center;
    opacity: 0.045;
  }
  .watermark span {
    font-size: 64px;
    font-weight: 800;
    letter-spacing: 10px;
    color: #ffffff;
    white-space: nowrap;
  }
</style>
</head>
<body>
<div class="watermark" aria-hidden="true">${watermarks}</div>
<div class="wrap">
  <div class="banner">
    <h1>Transcript Ticket ${escapeHtml(ticketNum)}</h1>
    <p>${escapeHtml(guildName)} • ${escapeHtml(channel.client?.user?.username || 'VOX-Bot')}${isStaffReport ? ' • Izolat' : ''}</p>
    <table>
      <tr><th>Server</th><td>${escapeHtml(guildName)}</td></tr>
      <tr><th>Deschis de</th><td>${escapeHtml(openerName)}</td></tr>
      <tr><th>Categorie</th><td>${escapeHtml(categoryLabel)}</td></tr>
      <tr><th>Motiv</th><td>${escapeHtml(reasonLabel)}</td></tr>
      <tr><th>Creat la</th><td>${escapeHtml(createdAtLabel)}</td></tr>
      <tr><th>Status</th><td>${escapeHtml(statusLabel)}</td></tr>
      <tr><th>Mesaje</th><td>${messages.length}</td></tr>
    </table>
  </div>
  <div class="chat">
${renderedMessages.join('\n') || '<div class="msg"><div class="body"><div class="text">Nu există mesaje.</div></div></div>'}
  </div>
</div>
<script>
document.addEventListener('click', function (event) {
  var el = event.target.closest('[data-id]');
  if (!el) return;
  var id = el.getAttribute('data-id');
  if (!id) return;
  function done() {
    var prev = el.getAttribute('data-tip');
    el.setAttribute('data-tip', 'Copiat!');
    el.classList.add('copied');
    setTimeout(function () {
      el.setAttribute('data-tip', prev);
      el.classList.remove('copied');
    }, 1300);
  }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(id).then(done, done);
  } else {
    var ta = document.createElement('textarea');
    ta.value = id;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (err) {}
    document.body.removeChild(ta);
    done();
  }
});
</script>
</body>
</html>`;

    const buffer = Buffer.from(html, 'utf8');
    const safeName = channel.name.replace(/[^a-zA-Z0-9_-]/g, '') || channel.id;
    const fileName = paddedNum
      ? `transcript-ticket-${paddedNum}.html`
      : `transcript-${safeName}.html`;
    const attachment = new AttachmentBuilder(buffer, { name: fileName });

    logger.info('Successfully generated HTML transcript', {
      channelId: channel.id,
      channelName: channel.name,
      fileName,
      messageCount: messages.length,
      size: buffer.length,
    });

    return { attachment, messageCount: messages.length };
  } catch (error) {
    logger.error('Failed to generate HTML transcript:', error);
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
      footer: { text: `Ticket ID: ${ticketData.id || channel.id}` },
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
          ticketId: ticketData.id || channel.id,
          ticketNumber,
        });

        await deleteTicketData(channel.guild.id, channel.id).catch((dbErr) => {
          logger.warn('Failed to delete ticket record from DB before channel delete', {
            channelId: channel.id,
            error: dbErr?.message,
          });
        });

        await channel.delete(`Ticket deleted by ${deleter.tag}`);
      } catch (deleteError) {
        logger.error('Failed to delete ticket channel', {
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

// ticketLogging.js

import { ChannelType } from 'discord.js';
import { getGuildConfig } from '../../services/config/guildConfig.js';
import { logger } from '../logger.js';
import {
  buildStandardLogEmbed,
  formatRatingStars,
  resolveUserAuthor,
} from '../logging/logEmbeds.js';

export async function logTicketEvent({ client, guildId, event }) {
  try {
    const guild =
      client.guilds.cache.get(guildId) ||
      (await client.guilds.fetch(guildId).catch(() => null));

    if (!guild) {
      logger.warn(`logTicketEvent invoked without valid guild: ${guildId}`);
      return;
    }

    const config = (await getGuildConfig(client, guildId)) || {};
    const category = event.category || event.metadata?.category || null;

    // Dacă router-ul a trimis deja un logChannelId explicit pentru report_staff, îl respectăm
    const explicitLogChannelId = event.logChannelId || null;
    const logChannelId =
      category === 'report_staff'
        ? explicitLogChannelId || getLogChannelForEventType(config, event.type, category)
        : getLogChannelForEventType(config, event.type, category) || explicitLogChannelId;

    if (!logChannelId) {
      if (category === 'report_staff') {
        logger.warn(`Isolated log channel missing for report_staff in guild ${guildId}`);
      }
      return;
    }

    const channel =
      guild.channels.cache.get(logChannelId) ||
      (await guild.channels.fetch(logChannelId).catch(() => null));

    if (!channel) {
      logger.warn(
        `Ticket log channel not found: ${logChannelId} for event type: ${event.type}`
      );
      return;
    }

    const requiredPerms =
      Array.isArray(event.attachments) && event.attachments.length > 0
        ? ['SendMessages', 'EmbedLinks', 'AttachFiles']
        : ['SendMessages', 'EmbedLinks'];

    const permissions = channel.permissionsFor(guild.members.me);
    if (!permissions || !permissions.has(requiredPerms)) {
      logger.warn(
        `Missing permissions (${requiredPerms.join(', ')}) in ticket log channel: ${logChannelId}`
      );
      return;
    }

    const embed = await createTicketLogEmbed(guild, { ...event, category });

    const messageOptions = { embeds: [embed] };

    // Pentru report_staff evităm ping-uri accidentale
    if (category === 'report_staff') {
      messageOptions.allowedMentions = { parse: [] };
    }

    if (Array.isArray(event.attachments) && event.attachments.length > 0) {
      messageOptions.files = event.attachments;
    }

    await channel.send(messageOptions);
    logger.info(
      `Ticket event logged: ${event.type} (category: ${category || 'default'}) in guild ${guildId}`
    );
  } catch (error) {
    logger.error('Error logging ticket event:', error);
  }
}

export async function logTicketFeedback({
  client,
  guildId,
  ticketNumber,
  ticketChannelId,
  userId,
  rating = null,
  comment = null,
  category = null,
}) {
  await logTicketEvent({
    client,
    guildId,
    event: {
      type: 'feedback',
      category,
      ticketId: ticketChannelId,
      ticketNumber,
      userId,
      metadata: {
        rating,
        comment,
        category,
      },
    },
  });
}

function getLogChannelForEventType(config, eventType, category = null) {
  // Loguri strict separate și izolate pentru report_staff (fără fallback în logul general)
  if (category === 'report_staff') {
    return (
      config?.staffReportLogsChannelId ||
      config?.staffReportLogChannelId ||
      process.env.ADMIN_TICKETS_LOG_CHANNEL_ID ||
      null
    );
  }

  switch (eventType) {
    case 'transcript':
      return config?.ticketTranscriptChannelId || config?.ticketLogsChannelId || null;

    case 'open':
    case 'close':
    case 'delete':
    case 'claim':
    case 'unclaim':
    case 'priority':
    case 'pin':
    case 'unpin':
    case 'feedback':
      return config?.ticketLogsChannelId || null;

    default:
      return null;
  }
}

const TICKET_EVENT_STYLES = {
  open: { color: 0x5865f2, title: 'Ticket Created' },
  close: { color: 0xed4245, title: 'Ticket Closed' },
  delete: { color: 0x8b0000, title: 'Ticket Deleted' },
  claim: { color: 0x5865f2, title: 'Ticket Claimed' },
  unclaim: { color: 0xfaa61a, title: 'Ticket Unclaimed' },
  priority: { color: 0x9b59b6, title: 'Priority Updated' },
  transcript: { color: 0x57f287, title: 'Transcript Generated' },
  feedback: { color: 0x57f287, title: 'Feedback Received' },
};

async function createTicketLogEmbed(guild, event) {
  const category = event.category || null;
  const rawNumber = event.ticketNumber;
  const formattedNumber =
    rawNumber !== undefined && rawNumber !== null && String(rawNumber).trim() !== ''
      ? String(rawNumber).padStart(4, '0')
      : null;
  const ticketRef = formattedNumber
    ? `#${formattedNumber}`
    : event.ticketId
      ? `<#${event.ticketId}>`
      : 'Unknown';
  const channelMention = event.ticketId ? `<#${event.ticketId}>` : null;
  const channelLabel =
    event.metadata?.channelName ||
    (formattedNumber
      ? category === 'report_staff'
        ? `staff-report-${formattedNumber}`
        : `ticket-${formattedNumber}`
      : null) ||
    (event.ticketId ? `id:${event.ticketId}` : null);
  const executorMention = event.executorId ? `<@${event.executorId}>` : null;
  const userMention = event.userId ? `<@${event.userId}>` : null;

  // Format diferit (mai strict) pentru report_staff
  if (category === 'report_staff') {
    const inlineFields = [
      { name: 'Ticket', value: ticketRef, inline: true },
      { name: 'Event', value: String(event.type || 'event').toUpperCase(), inline: true },
    ];

    if (channelLabel) {
      inlineFields.push({ name: 'Channel', value: channelLabel, inline: true });
    }

    const fields = [];
    if (event.reason) {
      fields.push({
        name: 'Internal Note',
        value: String(event.reason).slice(0, 1024),
        inline: false,
      });
    }

    return buildStandardLogEmbed({
      color: 0x991b1b,
      title: '🔒 Confidential Staff Report Audit',
      inlineFields,
      fields,
      author: null,
      footer: { text: 'VOX-Bot Ticketing • Restricted Audit' },
    });
  }

  const style = TICKET_EVENT_STYLES[event.type] || {
    color: 0x95a5a6,
    title: 'Ticket Event',
  };

  const inlineFields = [];
  const fields = [];
  let author = null;
  const footer = { text: 'VOX-Bot Ticketing' };

  if (category) {
    inlineFields.push({ name: 'Category', value: category, inline: true });
  }

  switch (event.type) {
    case 'open':
      author = await resolveUserAuthor(guild.client, event.userId);
      inlineFields.push(
        { name: 'Ticket', value: ticketRef, inline: true },
        { name: 'Creator', value: userMention || 'Unknown', inline: true }
      );
      if (channelMention) {
        inlineFields.push({ name: 'Channel', value: channelMention, inline: true });
      }
      if (event.reason) {
        fields.push({
          name: 'Reason',
          value: String(event.reason).slice(0, 1024),
          inline: false,
        });
      }
      break;

    case 'close':
      author = await resolveUserAuthor(guild.client, event.executorId);
      inlineFields.push(
        { name: 'Ticket', value: ticketRef, inline: true },
        { name: 'Closed by', value: executorMention || 'Unknown', inline: true }
      );
      if (channelMention) {
        inlineFields.push({ name: 'Channel', value: channelMention, inline: true });
      }
      if (event.reason) {
        fields.push({
          name: 'Reason',
          value: String(event.reason).slice(0, 1024),
          inline: false,
        });
      }
      break;

    case 'delete':
      author = await resolveUserAuthor(guild.client, event.executorId);
      inlineFields.push(
        { name: 'Ticket', value: ticketRef, inline: true },
        { name: 'Deleted by', value: executorMention || 'Unknown', inline: true }
      );
      if (channelLabel) {
        inlineFields.push({ name: 'Channel', value: channelLabel, inline: true });
      }
      break;

    case 'claim':
    case 'unclaim':
      author = await resolveUserAuthor(guild.client, event.executorId);
      inlineFields.push(
        { name: 'Ticket', value: ticketRef, inline: true },
        {
          name: event.type === 'claim' ? 'Claimed by' : 'Unclaimed by',
          value: executorMention || 'Unknown',
          inline: true,
        }
      );
      break;

    case 'priority': {
      const priorityEmojis = {
        none: '⚪',
        low: '🔵',
        medium: '🟢',
        high: '🟡',
        urgent: '🔴',
      };
      const priorityLabel = event.priority
        ? `${priorityEmojis[event.priority] || '⚪'} ${event.priority.charAt(0).toUpperCase()}${event.priority.slice(1)}`
        : 'Unknown';
      author = await resolveUserAuthor(guild.client, event.executorId);
      inlineFields.push(
        { name: 'Ticket', value: ticketRef, inline: true },
        { name: 'Priority', value: priorityLabel, inline: true },
        { name: 'Updated by', value: executorMention || 'Unknown', inline: true }
      );
      break;
    }

    case 'transcript':
      inlineFields.push(
        { name: 'Ticket', value: ticketRef, inline: true },
        { name: 'Creator', value: userMention || 'Unknown', inline: true }
      );
      if (channelLabel) {
        inlineFields.push({ name: 'Channel', value: channelLabel, inline: true });
      }
      if (event.metadata?.messageCount) {
        inlineFields.push({
          name: 'Messages',
          value: String(event.metadata.messageCount),
          inline: true,
        });
      }
      if (event.metadata?.duration) {
        fields.push({
          name: 'Duration',
          value: String(event.metadata.duration),
          inline: false,
        });
      }
      if (event.metadata?.subject || event.reason) {
        fields.push({
          name: 'Subject',
          value: String(event.metadata?.subject || event.reason).slice(0, 1024),
          inline: false,
        });
      }
      break;

    case 'feedback': {
      const rating = event.metadata?.rating ?? event.rating;
      const comment = event.metadata?.comment;
      const ratingDisplay = formatRatingStars(rating) || 'No rating';

      author = await resolveUserAuthor(guild.client, event.userId);
      inlineFields.push(
        { name: 'Ticket', value: ticketRef, inline: true },
        { name: 'Rating', value: ratingDisplay, inline: true }
      );

      if (comment) {
        fields.push({
          name: 'Comment',
          value: String(comment).slice(0, 1024),
          inline: false,
        });
      }
      break;
    }

    default:
      inlineFields.push({ name: 'Ticket', value: ticketRef, inline: true });
      if (event.reason) {
        fields.push({
          name: 'Details',
          value: String(event.reason).slice(0, 1024),
          inline: false,
        });
      }
  }

  const titlePrefix = event.type === 'feedback' ? '⭐ ' : '';
  return buildStandardLogEmbed({
    color: style.color,
    title: `${titlePrefix}${style.title}`,
    inlineFields,
    fields,
    author,
    footer,
  });
}

export async function getTicketLoggingConfig(client, guildId) {
  const config = (await getGuildConfig(client, guildId)) || {};
  const staffReportChannel =
    config.staffReportLogsChannelId || config.staffReportLogChannelId || null;

  return {
    enabled: !!(
      config.ticketLogsChannelId ||
      config.ticketTranscriptChannelId ||
      staffReportChannel
    ),
    lifecycleChannelId: config.ticketLogsChannelId || null,
    transcriptChannelId: config.ticketTranscriptChannelId || null,
    staffReportLogsChannelId: staffReportChannel,
  };
}

export function validateLogChannel(channel, botMember) {
  if (!channel || channel.type !== ChannelType.GuildText) {
    return {
      valid: false,
      error: 'Channel must be a text channel.',
    };
  }

  const permissions = channel.permissionsFor(botMember);
  const requiredPermissions = ['SendMessages', 'EmbedLinks'];

  const missing = requiredPermissions.filter((perm) => !permissions.has(perm));

  if (missing.length > 0) {
    return {
      valid: false,
      error: `Missing permissions: ${missing.join(', ')}`,
    };
  }

  return { valid: true };
}

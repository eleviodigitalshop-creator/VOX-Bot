import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  Events,
  MessageFlags,
  PermissionFlagsBits,
} from 'discord.js';
import { logTicketEvent } from '../utils/ticket/ticketLogging.js';
import { pgDb, initializeDatabase, incrementTicketCounter } from '../utils/database.js';
import { logger } from '../utils/logger.js';
import ticketsConfig from '../config/tickets.config.js';
import { generateTranscript } from '../services/ticket.js';
import * as ticketButtonHandlers from '../handlers/ticketButtons.js';

const {
  createTicketModalHandler,
  closeTicketHandler,
  closeTicketModalHandler,
  claimTicketHandler,
  unclaimTicketHandler,
  reopenTicketHandler,
  transcriptTicketHandler,
  deleteTicketHandler,
  pinTicketHandler,
  priorityTicketHandler,
} = ticketButtonHandlers;

const SUPPORT_TEAM_PING = [process.env.ROLE_SUPPORT_TEAM].filter(Boolean);

const TICKET_META = {
  report_staff: {
    label: 'Report Staff',
    prefix: 'staff-report',
    parentId:
      ticketsConfig?.categories?.report_staff?.parentCategoryId ||
      process.env.TICKETS_STAFF_REPORT_CAT ||
      process.env.TICKET_CAT_STAFF_REPORT ||
      null,
    staffRoleIds: [],
    logChannelId:
      ticketsConfig?.categories?.report_staff?.logChannelId ||
      process.env.ADMIN_TICKETS_LOG_CHANNEL_ID ||
      null,
    pingRoleIds: [],
    secret: true,
  },
  report_member: {
    label: 'Report Member',
    prefix: 'member-report',
    parentId:
      ticketsConfig?.categories?.report_member?.parentCategoryId ||
      process.env.TICKETS_MOD_CAT ||
      process.env.TICKET_CAT_MEMBER_REPORT ||
      null,
    staffRoleIds: [
      process.env.ROLE_MOD,
      process.env.ROLE_OPERATOR,
      process.env.ROLE_MANAGER,
      process.env.ROLE_ADMIN,
    ].filter(Boolean),
    logChannelId:
      ticketsConfig?.categories?.report_member?.logChannelId ||
      process.env.TICKET_LOG_CHANNEL_ID ||
      null,
    pingRoleIds: SUPPORT_TEAM_PING,
    secret: false,
  },
  partnerships: {
    label: 'Partnerships',
    prefix: 'partner',
    parentId:
      ticketsConfig?.categories?.partnerships?.parentCategoryId ||
      process.env.TICKETS_PARTNER_CAT ||
      process.env.TICKET_CAT_PARTNERSHIPS ||
      null,
    staffRoleIds: [process.env.ROLE_MANAGER, process.env.ROLE_ADMIN].filter(Boolean),
    logChannelId:
      ticketsConfig?.categories?.partnerships?.logChannelId ||
      process.env.TICKET_LOG_CHANNEL_ID ||
      null,
    pingRoleIds: SUPPORT_TEAM_PING,
    secret: false,
  },
  questions: {
    label: 'Întrebări',
    prefix: 'intrebari',
    parentId:
      ticketsConfig?.categories?.questions?.parentCategoryId ||
      process.env.TICKETS_QUESTIONS_CAT ||
      process.env.TICKET_CAT_QUESTIONS ||
      null,
    staffRoleIds: [
      process.env.ROLE_HELPER,
      process.env.ROLE_MOD,
      process.env.ROLE_OPERATOR,
      process.env.ROLE_MANAGER,
    ].filter(Boolean),
    logChannelId:
      ticketsConfig?.categories?.questions?.logChannelId ||
      process.env.TICKET_LOG_CHANNEL_ID ||
      null,
    pingRoleIds: SUPPORT_TEAM_PING,
    secret: false,
  },
};

function isSnowflake(id) {
  return typeof id === 'string' && /^\d{17,20}$/.test(id);
}

async function getSqlPool(client) {
  if (pgDb?.pool && typeof pgDb.pool.query === 'function') {
    return pgDb.pool;
  }

  if (typeof initializeDatabase === 'function') {
    try {
      await initializeDatabase();
    } catch (err) {
      logger.warn('ticketCreateHandler: initializeDatabase() failed:', err);
    }
  }

  if (pgDb?.pool && typeof pgDb.pool.query === 'function') {
    return pgDb.pool;
  }
  if (pgDb && typeof pgDb.query === 'function') {
    return pgDb;
  }
  if (client?.db && typeof client.db.query === 'function') {
    return client.db;
  }
  return null;
}

async function resolveNextTicketNumber(sqlPool, guildId) {
  if (typeof incrementTicketCounter === 'function') {
    try {
      const counterNum = await incrementTicketCounter(guildId);
      if (Number.isFinite(Number(counterNum)) && Number(counterNum) > 0) {
        return Number(counterNum);
      }
    } catch (err) {
      logger.warn('incrementTicketCounter failed, falling back to DB max:', err?.message);
    }
  }

  const maxRes = await sqlPool.query(
    `SELECT COALESCE(MAX((data->>'ticketNumber')::int), 0)::int AS max_num
     FROM ticket_data
     WHERE guild_id = $1`,
    [guildId]
  );
  return (maxRes.rows[0]?.max_num || 0) + 1;
}

async function handleTranscriptButtonFallback(interaction, client) {
  if (transcriptTicketHandler?.execute) {
    await transcriptTicketHandler.execute(interaction, client);
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const channel = interaction.channel;
  if (!channel || !interaction.guildId) {
    await interaction.editReply({ content: 'Canal invalid pentru transcript.' });
    return;
  }

  const sqlPool = await getSqlPool(client);
  let ticketData = null;
  if (sqlPool) {
    const res = await sqlPool
      .query(
        `SELECT data FROM ticket_data WHERE guild_id = $1 AND channel_id = $2 LIMIT 1`,
        [interaction.guildId, channel.id]
      )
      .catch(() => null);
    ticketData = res?.rows?.[0]?.data || null;
  }

  const result = await generateTranscript(channel, ticketData);
  if (!result?.attachment) {
    await interaction.editReply({ content: 'Nu am putut genera transcriptul.' });
    return;
  }

  await interaction.editReply({
    content: `Transcript generat (${result.messageCount} mesaje).`,
    files: [result.attachment],
  });
}

export async function handleTicketCreateSelect(interaction, client) {
  if (
    !interaction.isStringSelectMenu() ||
    (interaction.customId !== 'ticket:open_select' && interaction.customId !== 'ticket:create')
  ) {
    return false;
  }

  const category = interaction.values?.[0];
  const cfg = TICKET_META[category];
  if (!cfg) {
    await interaction.reply({
      content: 'Categorie de tichet invalidă.',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  if (cfg.secret && !isSnowflake(cfg.logChannelId)) {
    logger.error('report_staff missing isolated logChannelId', { guildId: interaction.guildId });
    await interaction.reply({
      content: 'Canalul privat de log pentru Report Staff nu este configurat încă.',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  const sqlPool = await getSqlPool(client);
  if (!sqlPool) {
    logger.error('ticketCreateHandler: pgDb.pool.query is not available', {
      guildId: interaction.guildId,
      userId: interaction.user.id,
      category,
      lastFailureReason: pgDb?.lastFailureReason,
      lastFailureMessage: pgDb?.lastFailureMessage,
    });
    await interaction.reply({
      content: 'Baza de date nu este disponibilă momentan. Încearcă din nou.',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  const existing = await sqlPool.query(
    `SELECT channel_id
     FROM ticket_data
     WHERE guild_id = $1
       AND data->>'authorId' = $2
       AND data->>'category' = $3
       AND COALESCE(data->>'status', 'open') = 'open'
     LIMIT 1`,
    [interaction.guildId, interaction.user.id, category]
  );

  if (existing.rowCount > 0) {
    await interaction.reply({
      content: `Ai deja un tichet deschis aici: <#${existing.rows[0].channel_id}>`,
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  const overwrites = [
    {
      id: interaction.guild.roles.everyone.id,
      deny: [PermissionFlagsBits.ViewChannel],
    },
    {
      id: interaction.user.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.AttachFiles,
      ],
    },
  ];

  if (!cfg.secret) {
    for (const roleId of cfg.staffRoleIds) {
      if (!isSnowflake(roleId)) continue;
      overwrites.push({
        id: roleId,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.AttachFiles,
        ],
      });
    }
  }

  const ticketNumber = await resolveNextTicketNumber(sqlPool, interaction.guildId);
  const formattedTicketNumber = String(ticketNumber).padStart(4, '0');

  const channel = await interaction.guild.channels.create({
    name: `${cfg.prefix}-${formattedTicketNumber}`.slice(0, 95),
    type: ChannelType.GuildText,
    parent: isSnowflake(cfg.parentId) ? cfg.parentId : null,
    topic: `ticket=${ticketNumber}|category=${category}|author=${interaction.user.id}`,
    permissionOverwrites: overwrites,
  });

  const ticketPayload = {
    id: channel.id,
    ticketNumber,
    userId: interaction.user.id,
    authorId: interaction.user.id,
    authorTag: interaction.user.tag,
    category,
    status: 'open',
    createdAt: new Date().toISOString(),
  };

  await sqlPool.query(
    `INSERT INTO ticket_data (guild_id, channel_id, data, created_at, updated_at)
     VALUES ($1, $2, $3::jsonb, NOW(), NOW())
     ON CONFLICT (channel_id) DO UPDATE
       SET data = EXCLUDED.data, updated_at = NOW()`,
    [interaction.guildId, channel.id, JSON.stringify(ticketPayload)]
  );

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ticket:claim').setLabel('Claim').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('ticket:close').setLabel('Close').setStyle(ButtonStyle.Danger)
  );

  const embed = new EmbedBuilder()
    .setColor(cfg.secret ? 0x991b1b : 0x5865f2)
    .setTitle(`${cfg.label} — #${formattedTicketNumber}`)
    .setDescription(`Salut <@${interaction.user.id}>, scrie aici detaliile și dovezile.`)
    .setTimestamp();

  const pings = cfg.secret
    ? ''
    : cfg.pingRoleIds.filter(isSnowflake).map((id) => `<@&${id}>`).join(' ');

  await channel.send({
    content: pings || undefined,
    embeds: [embed],
    components: [row],
  });

  await logTicketEvent({
    client,
    guildId: interaction.guildId,
    event: {
      type: 'open',
      category,
      ticketId: channel.id,
      ticketNumber,
      userId: interaction.user.id,
      logChannelId: cfg.logChannelId,
      isolated: cfg.secret,
      metadata: {
        channelId: channel.id,
        channelName: channel.name,
      },
    },
  });

  await interaction.reply({
    content: `Tichetul **${cfg.label}** a fost creat: ${channel}`,
    flags: MessageFlags.Ephemeral,
  });

  return true;
}

export default {
  name: Events.InteractionCreate,
  once: false,

  async execute(interaction, client) {
    try {
      if (interaction.isStringSelectMenu()) {
        if (
          interaction.customId === 'ticket:open_select' ||
          interaction.customId === 'ticket:create'
        ) {
          await handleTicketCreateSelect(interaction, client);
          return;
        }
        const menuHandler =
          client.selectMenus?.get(interaction.customId) ||
          client.menus?.get(interaction.customId);
        if (menuHandler?.execute) {
          await menuHandler.execute(interaction, client);
          return;
        }
      }

      if (interaction.isButton()) {
        const id = interaction.customId;
        if (id === 'ticket:claim' || id === 'ticket_claim') {
          await claimTicketHandler.execute(interaction, client);
          return;
        }
        if (id === 'ticket:close' || id === 'ticket_close') {
          await closeTicketHandler.execute(interaction, client);
          return;
        }
        if (id === 'ticket_unclaim') {
          await unclaimTicketHandler.execute(interaction, client);
          return;
        }
        if (id === 'ticket_reopen') {
          await reopenTicketHandler.execute(interaction, client);
          return;
        }
        if (id === 'ticket_transcript' || id === 'ticket:transcript') {
          await handleTranscriptButtonFallback(interaction, client);
          return;
        }
        if (id === 'ticket_delete') {
          await deleteTicketHandler.execute(interaction, client);
          return;
        }
        if (id === 'ticket_pin') {
          await pinTicketHandler.execute(interaction, client);
          return;
        }
        if (id.startsWith('ticket_priority:')) {
          const priority = id.split(':')[1];
          await priorityTicketHandler.execute(interaction, client, [priority]);
          return;
        }

        const btnHandler = client.buttons?.get(id);
        if (btnHandler?.execute) {
          await btnHandler.execute(interaction, client);
          return;
        }
      }

      if (interaction.isModalSubmit()) {
        const id = interaction.customId;
        if (id === 'create_ticket_modal') {
          await createTicketModalHandler.execute(interaction, client);
          return;
        }
        if (id === 'ticket_close_modal') {
          await closeTicketModalHandler.execute(interaction, client);
          return;
        }

        const modalHandler = client.modals?.get(id);
        if (modalHandler?.execute) {
          await modalHandler.execute(interaction, client);
          return;
        }
      }

      if (interaction.isChatInputCommand()) {
        const command = client.commands?.get(interaction.commandName);
        if (command?.execute) {
          await command.execute(interaction, client);
          return;
        }
      }
    } catch (error) {
      logger.error('Error in interactionCreate:', error);
      try {
        const payload = {
          content: 'A apărut o eroare la procesarea interacțiunii.',
          flags: MessageFlags.Ephemeral,
        };
        if (interaction.deferred || interaction.replied) {
          await interaction.followUp(payload);
        } else {
          await interaction.reply(payload);
        }
      } catch (_) {}
    }
  },
};

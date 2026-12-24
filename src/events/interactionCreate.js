import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits,
} from 'discord.js';
import { logTicketEvent } from '../utils/ticket/ticketLogging.js';
import { logger } from '../utils/logger.js';

const TICKET_META = {
  report_staff: {
    label: 'Report Staff',
    prefix: 'staff-report',
    parentId: process.env.TICKETS_STAFF_REPORT_CAT || null,
    staffRoleIds: [process.env.ROLE_ADMIN].filter(Boolean),
    secret: true,
  },
  report_member: {
    label: 'Report Member',
    prefix: 'member-report',
    parentId: process.env.TICKETS_MOD_CAT || null,
    staffRoleIds: [
      process.env.ROLE_MOD,
      process.env.ROLE_OPERATOR,
      process.env.ROLE_MANAGER,
      process.env.ROLE_ADMIN,
    ].filter(Boolean),
    secret: false,
  },
  partnerships: {
    label: 'Partnerships',
    prefix: 'partner',
    parentId: process.env.TICKETS_PARTNER_CAT || null,
    staffRoleIds: [process.env.ROLE_MANAGER, process.env.ROLE_ADMIN].filter(Boolean),
    secret: false,
  },
  questions: {
    label: 'Întrebări',
    prefix: 'intrebari',
    parentId: process.env.TICKETS_QUESTIONS_CAT || null,
    staffRoleIds: [
      process.env.ROLE_HELPER,
      process.env.ROLE_MOD,
      process.env.ROLE_OPERATOR,
      process.env.ROLE_MANAGER,
    ].filter(Boolean),
    secret: false,
  },
};

function isSnowflake(id) {
  return typeof id === 'string' && /^\d{17,20}$/.test(id);
}

export async function handleTicketCreateSelect(interaction, client) {
  if (!interaction.isStringSelectMenu() || interaction.customId !== 'ticket:create') {
    return false;
  }

  const category = interaction.values?.[0];
  const cfg = TICKET_META[category];
  if (!cfg) {
    return false;
  }

  const db = client?.db;
  if (!db || typeof db.query !== 'function') {
    logger.error('ticketCreateHandler: client.db.query is not available', {
      guildId: interaction.guildId,
      userId: interaction.user.id,
      category,
    });
    await interaction.reply({
      content: 'Baza de date nu este disponibilă momentan. Încearcă din nou.',
      ephemeral: true,
    });
    return true;
  }

  const existing = await db.query(
    `SELECT channel_id FROM tickets
     WHERE guild_id = $1 AND author_id = $2 AND category = $3 AND status = 'open'
     LIMIT 1`,
    [interaction.guildId, interaction.user.id, category]
  );

  if (existing.rowCount > 0) {
    await interaction.reply({
      content: `Ai deja un tichet deschis aici: <#${existing.rows[0].channel_id}>`,
      ephemeral: true,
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

  for (const roleId of cfg.staffRoleIds) {
    if (!isSnowflake(roleId)) continue;
    overwrites.push({
      id: roleId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    });
  }

  const channel = await interaction.guild.channels.create({
    name: `${cfg.prefix}-${interaction.user.id}`.slice(0, 95),
    type: ChannelType.GuildText,
    parent: isSnowflake(cfg.parentId) ? cfg.parentId : null,
    permissionOverwrites: overwrites,
  });

  const insertRes = await db.query(
    `INSERT INTO tickets (guild_id, channel_id, author_id, category, status)
     VALUES ($1, $2, $3, $4, 'open')
     RETURNING id, channel_id, category, status`,
    [interaction.guildId, channel.id, interaction.user.id, category]
  );

  const ticket = insertRes.rows[0];

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ticket:claim').setLabel('Claim').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('ticket:close').setLabel('Close').setStyle(ButtonStyle.Danger)
  );

  const embed = new EmbedBuilder()
    .setColor(cfg.secret ? 0x991b1b : 0x5865f2)
    .setTitle(`${cfg.label} — #${ticket.id}`)
    .setDescription(`Salut <@${interaction.user.id}>, scrie aici detaliile și dovezile.`)
    .setTimestamp();

  await channel.send({ embeds: [embed], components: [row] });

  await logTicketEvent({
    client,
    guildId: interaction.guildId,
    event: {
      type: 'open',
      category,
      ticketId: channel.id,
      ticketNumber: ticket.id,
      userId: interaction.user.id,
    },
  });

  await interaction.reply({
    content: `Tichetul **${cfg.label}** a fost creat: ${channel}`,
    ephemeral: true,
  });

  return true;
}

const { PermissionFlagsBits } = require('discord.js');

const TICKET_CATEGORIES = {
  report_staff: {
    label: 'Report Staff',
    description: 'Reclamații sau abuzuri ale unui membru staff',
    prefix: 'staff-report',
    parentId: process.env.TICKETS_STAFF_REPORT_CAT || 'ID_CATEGORIE_STAFF_REPORT',
    logChannelId: process.env.LOG_STAFF_REPORTS || 'ID_CANAL_LOG_DOAR_ADMIN',
    secretLog: true,
    staffRoles: [process.env.ROLE_ADMIN].filter(Boolean),
  },
  report_member: {
    label: 'Report Member',
    description: 'Raportează un membru, spam, scam sau link-uri',
    prefix: 'member-report',
    parentId: process.env.TICKETS_MOD_CAT || 'ID_CATEGORIE_MOD',
    logChannelId: process.env.LOG_TICKETS_DEFAULT || 'ID_CANAL_LOG_TICKETE',
    secretLog: false,
    staffRoles: [
      process.env.ROLE_MOD,
      process.env.ROLE_OPERATOR,
      process.env.ROLE_MANAGER,
      process.env.ROLE_ADMIN,
    ].filter(Boolean),
  },
  partnerships: {
    label: 'Partnerships',
    description: 'Propuneri de parteneriat, colaborări sau evenimente',
    prefix: 'partner',
    parentId: process.env.TICKETS_PARTNER_CAT || 'ID_CATEGORIE_PARTNER',
    logChannelId: process.env.LOG_TICKETS_DEFAULT || 'ID_CANAL_LOG_TICKETE',
    secretLog: false,
    staffRoles: [process.env.ROLE_MANAGER, process.env.ROLE_ADMIN].filter(Boolean),
  },
  questions: {
    label: 'Întrebări',
    description: 'Suport general, roluri, reguli sau nelămuriri',
    prefix: 'intrebari',
    parentId: process.env.TICKETS_QUESTIONS_CAT || 'ID_CATEGORIE_INTREBARI',
    logChannelId: process.env.LOG_TICKETS_DEFAULT || 'ID_CANAL_LOG_TICKETE',
    secretLog: false,
    staffRoles: [
      process.env.ROLE_HELPER,
      process.env.ROLE_MOD,
      process.env.ROLE_OPERATOR,
      process.env.ROLE_MANAGER,
    ].filter(Boolean),
  },
};

function buildOverwrites(guild, userId, cfg) {
  const overwrites = [
    {
      id: guild.roles.everyone.id,
      deny: [PermissionFlagsBits.ViewChannel],
    },
    {
      id: userId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.AttachFiles,
      ],
    },
  ];

  for (const roleId of cfg.staffRoles) {
    if (!/^\d+$/.test(roleId)) continue;
    overwrites.push({
      id: roleId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    });
  }

  return overwrites;
}

module.exports = { TICKET_CATEGORIES, buildOverwrites };

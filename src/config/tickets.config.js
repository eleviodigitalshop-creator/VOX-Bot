module.exports = {
  categories: {
    report_staff: {
      parentCategoryId: process.env.TICKET_CAT_STAFF_REPORT,
      staffRoleIds: [], // gol -> doar Admin/Owner + bot
      logChannelId: process.env.ADMIN_TICKETS_LOG_CHANNEL_ID, // #admin-tickets-log
      pingRoleIds: [],
    },
    report_member: {
      parentCategoryId: process.env.TICKET_CAT_MEMBER_REPORT,
      staffRoleIds: [process.env.ROLE_MOD, process.env.ROLE_OPERATOR, process.env.ROLE_MANAGER],
      logChannelId: process.env.TICKET_LOG_CHANNEL_ID,
      pingRoleIds: [process.env.ROLE_SUPPORT_TEAM],
    },
    partnerships: {
      parentCategoryId: process.env.TICKET_CAT_PARTNERSHIPS,
      staffRoleIds: [process.env.ROLE_OPERATOR, process.env.ROLE_MANAGER],
      logChannelId: process.env.TICKET_LOG_CHANNEL_ID,
      pingRoleIds: [],
    },
    questions: {
      parentCategoryId: process.env.TICKET_CAT_QUESTIONS,
      staffRoleIds: [process.env.ROLE_HELPER, process.env.ROLE_MOD],
      logChannelId: process.env.TICKET_LOG_CHANNEL_ID,
      pingRoleIds: [process.env.ROLE_SUPPORT_TEAM],
    },
  },
};

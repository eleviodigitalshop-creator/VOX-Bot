import { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder } from 'discord.js';
import { getCurrentMonthKey } from '../../services/staffStatsService.js';

function formatHours(seconds) {
  return (Number(seconds || 0) / 3600).toFixed(1) + 'h';
}

export default {
  slashOnly: true,
  category: 'Staff',
  data: new SlashCommandBuilder()
    .setName('staffstats')
    .setDescription('View or manage monthly staff statistics')
    .addSubcommand((sub) =>
      sub
        .setName('user')
        .setDescription('Show stats for a staff member')
        .addUserOption((opt) => opt.setName('member').setDescription('Staff member').setRequired(false))
        .addStringOption((opt) =>
          opt.setName('month').setDescription('Month YYYY-MM (default: current)').setRequired(false)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('leaderboard')
        .setDescription('Show monthly staff leaderboard')
        .addStringOption((opt) =>
          opt.setName('month').setDescription('Month YYYY-MM (default: current)').setRequired(false)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('add-partner')
        .setDescription('Log a partnership for a staff member')
        .addUserOption((opt) => opt.setName('member').setDescription('Staff member').setRequired(true))
    )
    .addSubcommand((sub) =>
      sub.setName('reset').setDescription('Archive and reset current month staff stats (Admin only)')
    ),

  async execute(interaction) {
    const staffStats = interaction.client.staffStats;
    if (!staffStats) {
      return interaction.reply({ content: 'Staff stats service is not initialized.', ephemeral: true });
    }

    const sub = interaction.options.getSubcommand();
    const guildId = interaction.guild.id;

    if (sub === 'user') {
      const target = interaction.options.getUser('member') || interaction.user;
      const month = interaction.options.getString('month') || getCurrentMonthKey();
      const s = await staffStats.getUserStats(guildId, target.id, month);

      const embed = new EmbedBuilder()
        .setTitle(`Staff Stats · ${target.username}`)
        .setDescription(`Period: \`${month}\` (resets on the 1st of each month)`)
        .addFields(
          { name: 'Messages', value: String(s.messages), inline: true },
          { name: 'VC Time', value: formatHours(s.vc_seconds), inline: true },
          { name: 'Timeouts', value: String(s.timeouts), inline: true },
          { name: 'Bans', value: String(s.bans), inline: true },
          { name: 'Partnerships', value: String(s.partnerships), inline: true }
        );

      return interaction.reply({ embeds: [embed] });
    }

    if (sub === 'leaderboard') {
      const month = interaction.options.getString('month') || getCurrentMonthKey();
      const rows = await staffStats.getLeaderboard(guildId, month, 10);

      if (!rows.length) {
        return interaction.reply({ content: `No staff stats recorded for \`${month}\`.`, ephemeral: true });
      }

      const lines = rows.map(
        (r, i) =>
          `**${i + 1}.** <@${r.user_id}> — 💬 ${r.messages} | 🎧 ${formatHours(r.vc_seconds)} | ⏳ ${r.timeouts} | 🔨 ${r.bans} | 🤝 ${r.partnerships}`
      );

      const embed = new EmbedBuilder()
        .setTitle(`Staff Leaderboard · ${month}`)
        .setDescription(lines.join('\n'));

      return interaction.reply({ embeds: [embed] });
    }

    if (sub === 'add-partner') {
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
        return interaction.reply({ content: 'Missing Manage Server permission.', ephemeral: true });
      }
      const target = interaction.options.getUser('member', true);
      await staffStats.incrementStat(guildId, target.id, 'partnerships', 1);
      return interaction.reply({ content: `Added 1 partnership to <@${target.id}> for ${getCurrentMonthKey()}.` });
    }

    if (sub === 'reset') {
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
        return interaction.reply({ content: 'Only Administrators can reset staff stats.', ephemeral: true });
      }
      const month = getCurrentMonthKey();
      await staffStats.archiveAndResetMonth(guildId, month);
      return interaction.reply({ content: `Archived and reset staff stats for \`${month}\`.` });
    }
  },
};

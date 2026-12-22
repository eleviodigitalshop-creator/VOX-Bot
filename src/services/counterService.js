import { ChannelType, PermissionFlagsBits } from 'discord.js';

const COUNTER_CHANNELS = {
  categoryName: 'VOX · STATS',
  members: { id: process.env.STATS_MEMBERS_CH_ID || null, prefix: 'Members: ' },
  boosts: { id: process.env.STATS_BOOSTS_CH_ID || null, prefix: 'Boosts: ' },
  motto: { id: process.env.STATS_MOTTO_CH_ID || null, label: 'the world is yours.' },
  intervalMs: 10 * 60 * 1000, // 10 min — evită rate-limit-ul pe channel.setName
};

async function ensureLockedVoice(guild, categoryId, name, existingId) {
  let channel = existingId ? guild.channels.cache.get(existingId) : null;

  const overwrites = [
    {
      id: guild.roles.everyone.id,
      allow: [PermissionFlagsBits.ViewChannel],
      deny: [PermissionFlagsBits.Connect],
    },
  ];

  if (!channel) {
    channel = await guild.channels.create({
      name,
      type: ChannelType.GuildVoice,
      parent: categoryId,
      permissionOverwrites: overwrites,
      reason: 'VOX live stats counter channel',
    });
  } else {
    await channel.permissionOverwrites.set(overwrites, 'VOX keep stats channel locked').catch(() => {});
  }

  return channel;
}

export function startVoxCounters(client, guildId) {
  const sync = async () => {
    const guild = await client.guilds.fetch(guildId).catch(() => null);
    if (!guild) return;

    await guild.members.fetch().catch(() => null);

    let category = guild.channels.cache.find(
      (c) => c.type === ChannelType.GuildCategory && c.name === COUNTER_CHANNELS.categoryName
    );
    if (!category) {
      category = await guild.channels.create({
        name: COUNTER_CHANNELS.categoryName,
        type: ChannelType.GuildCategory,
        reason: 'VOX stats category',
      }).catch(() => null);
    }

    const total = guild.memberCount;
    const boosts = guild.premiumSubscriptionCount ?? 0;

    const membersCh = await ensureLockedVoice(
      guild,
      category?.id ?? null,
      `${COUNTER_CHANNELS.members.prefix}${total}`,
      COUNTER_CHANNELS.members.id
    );
    const boostsCh = await ensureLockedVoice(
      guild,
      category?.id ?? null,
      `${COUNTER_CHANNELS.boosts.prefix}${boosts}`,
      COUNTER_CHANNELS.boosts.id
    );
    const mottoCh = await ensureLockedVoice(
      guild,
      category?.id ?? null,
      COUNTER_CHANNELS.motto.label,
      COUNTER_CHANNELS.motto.id
    );

    COUNTER_CHANNELS.members.id = membersCh.id;
    COUNTER_CHANNELS.boosts.id = boostsCh.id;
    COUNTER_CHANNELS.motto.id = mottoCh.id;

    const targetMembersName = `${COUNTER_CHANNELS.members.prefix}${total}`;
    if (membersCh.name !== targetMembersName) {
      await membersCh.setName(targetMembersName, 'VOX stats sync').catch(() => {});
    }

    const targetBoostsName = `${COUNTER_CHANNELS.boosts.prefix}${boosts}`;
    if (boostsCh.name !== targetBoostsName) {
      await boostsCh.setName(targetBoostsName, 'VOX stats sync').catch(() => {});
    }
  };

  sync();
  return setInterval(sync, COUNTER_CHANNELS.intervalMs);
}

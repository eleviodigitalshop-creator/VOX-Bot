import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { logger } from '../utils/logger.js';

const COUNTER_CHANNELS = {
  categoryName: 'VOX · STATS',
  members: { id: process.env.STATS_MEMBERS_CH_ID || null, prefix: 'Members: ' },
  boosts: { id: process.env.STATS_BOOSTS_CH_ID || null, prefix: 'Boosts: ' },
  motto: { id: process.env.STATS_MOTTO_CH_ID || null, label: 'the world is yours.' },
  intervalMs: 10 * 60 * 1000, // 10 min — evită rate-limit-ul pe channel.setName
};

async function findExistingVoice(guild, categoryId, existingId, matchFn) {
  const channels = guild.channels.cache.size ? guild.channels.cache : await guild.channels.fetch();

  if (existingId) {
    const byId = channels.get(existingId) || (await guild.channels.fetch(existingId).catch(() => null));
    if (byId && byId.type === ChannelType.GuildVoice) return byId;
  }

  return (
    channels.find(
      (ch) => ch && ch.type === ChannelType.GuildVoice && ch.parentId === categoryId && matchFn(ch)
    ) || null
  );
}

async function ensureLockedVoice(guild, categoryId, name, existingId, matchFn) {
  let channel = await findExistingVoice(guild, categoryId, existingId, matchFn);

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
    logger.info(`[VOX] Created counter channel "${name}" (${channel.id})`);
  } else {
    await channel.permissionOverwrites
      .set(overwrites, 'VOX keep stats channel locked')
      .catch((err) => logger.warn(`[VOX] Permission overwrite failed on ${channel.id}:`, err.message));
  }

  return channel;
}

export function startVoxCounters(client, guildId) {
  let running = false;

  const sync = async () => {
    if (running) return;
    running = true;

    try {
      const guild = await client.guilds.fetch(guildId);
      const me = guild.members.me || (await guild.members.fetchMe());

      if (!me?.permissions?.has(PermissionFlagsBits.ManageChannels)) {
        logger.error(`[VOX] Bot is missing Manage Channels permission in guild ${guildId}`);
        return;
      }

      await guild.channels.fetch().catch(() => null);

      const categories = guild.channels.cache.filter(
        (c) => c.type === ChannelType.GuildCategory && c.name === COUNTER_CHANNELS.categoryName
      );
      let category = categories.first() || null;

      if (!category) {
        category = await guild.channels.create({
          name: COUNTER_CHANNELS.categoryName,
          type: ChannelType.GuildCategory,
          reason: 'VOX stats category',
        });
        logger.info(`[VOX] Created category "${COUNTER_CHANNELS.categoryName}" (${category.id})`);
      }

      const total = guild.memberCount;
      const boosts = guild.premiumSubscriptionCount ?? 0;

      const membersTarget = `${COUNTER_CHANNELS.members.prefix}${total}`;
      const boostsTarget = `${COUNTER_CHANNELS.boosts.prefix}${boosts}`;
      const mottoTarget = COUNTER_CHANNELS.motto.label;

      const membersCh = await ensureLockedVoice(
        guild,
        category.id,
        membersTarget,
        COUNTER_CHANNELS.members.id,
        (ch) => ch.name.startsWith(COUNTER_CHANNELS.members.prefix)
      );
      const boostsCh = await ensureLockedVoice(
        guild,
        category.id,
        boostsTarget,
        COUNTER_CHANNELS.boosts.id,
        (ch) => ch.name.startsWith(COUNTER_CHANNELS.boosts.prefix)
      );
      const mottoCh = await ensureLockedVoice(
        guild,
        category.id,
        mottoTarget,
        COUNTER_CHANNELS.motto.id,
        (ch) => ch.name === COUNTER_CHANNELS.motto.label
      );

      COUNTER_CHANNELS.members.id = membersCh.id;
      COUNTER_CHANNELS.boosts.id = boostsCh.id;
      COUNTER_CHANNELS.motto.id = mottoCh.id;

      if (membersCh.name !== membersTarget) await membersCh.setName(membersTarget, 'VOX stats sync');
      if (boostsCh.name !== boostsTarget) await boostsCh.setName(boostsTarget, 'VOX stats sync');
      if (mottoCh.name !== mottoTarget) await mottoCh.setName(mottoTarget, 'VOX stats sync');

      logger.info(`[VOX] Synced counters: ${membersTarget} | ${boostsTarget} | ${mottoTarget}`);
    } catch (error) {
      logger.error(`[VOX] Counter sync failed: ${error?.code || ''} ${error?.message || error}`);
    } finally {
      running = false;
    }
  };

  sync();
  return setInterval(sync, COUNTER_CHANNELS.intervalMs);
}

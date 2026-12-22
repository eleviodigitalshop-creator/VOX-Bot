import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { logger } from '../utils/logger.js';

const COUNTER_CHANNELS = {
  categoryName: 'VOX · STATS',
  members: { id: process.env.STATS_MEMBERS_CH_ID || null, prefix: 'Members: ' },
  boosts: { id: process.env.STATS_BOOSTS_CH_ID || null, prefix: 'Boosts: ' },
  motto: { id: process.env.STATS_MOTTO_CH_ID || null, label: 'the world is yours.' },
  intervalMs: 10 * 60 * 1000, // 10 min — evită rate-limit-ul pe channel.setName
};

async function ensureLockedVoice(guild, categoryId, name, existingId) {
  let channel = existingId
    ? guild.channels.cache.get(existingId) || (await guild.channels.fetch(existingId).catch(() => null))
    : null;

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
    console.log(`[VOX-RAW] created channel "${name}" (${channel.id})`);
    logger.info(`[VOX] Created counter channel "${name}" (${channel.id})`);
  } else {
    await channel.permissionOverwrites
      .set(overwrites, 'VOX keep stats channel locked')
      .catch((err) => {
        console.warn(`[VOX-RAW] overwrite failed ${channel.id}: ${err.message}`);
        logger.warn(`[VOX] Permission overwrite failed on ${channel.id}:`, err.message);
      });
  }

  return channel;
}

export function startVoxCounters(client, guildId) {
  let running = false;

  const sync = async () => {
    if (running) return;
    running = true;
    console.log(`[VOX-RAW] sync entered ${guildId}`);
    logger.info(`[VOX] sync() entered for guild ${guildId}`);

    try {
      const guild = await client.guilds.fetch(guildId);
      console.log(`[VOX-RAW] guild ok: ${guild.name} (members=${guild.memberCount})`);
      logger.info(`[VOX] guild fetched: ${guild.name} (members=${guild.memberCount})`);

      const me = guild.members.me || (await guild.members.fetchMe());
      const hasManageChannels = Boolean(me?.permissions?.has(PermissionFlagsBits.ManageChannels));
      console.log(`[VOX-RAW] perm manageChannels=${hasManageChannels}`);
      logger.info(`[VOX] manageChannels=${hasManageChannels}`);

      if (!hasManageChannels) {
        console.error(`[VOX-RAW] missing Manage Channels in guild ${guildId}`);
        logger.error(`[VOX] Bot is missing Manage Channels permission in guild ${guildId}`);
        return;
      }

      guild.members.fetch().catch((err) => {
        console.warn(`[VOX-RAW] members.fetch warning: ${err.message}`);
        logger.warn(`[VOX] guild.members.fetch() warning: ${err.message}`);
      });

      let category = guild.channels.cache.find(
        (c) => c.type === ChannelType.GuildCategory && c.name === COUNTER_CHANNELS.categoryName
      );
      if (!category) {
        category = await guild.channels.create({
          name: COUNTER_CHANNELS.categoryName,
          type: ChannelType.GuildCategory,
          reason: 'VOX stats category',
        });
        console.log(`[VOX-RAW] created category "${COUNTER_CHANNELS.categoryName}" (${category.id})`);
        logger.info(`[VOX] Created category "${COUNTER_CHANNELS.categoryName}" (${category.id})`);
      }

      const total = guild.memberCount;
      const boosts = guild.premiumSubscriptionCount ?? 0;

      const membersTarget = `${COUNTER_CHANNELS.members.prefix}${total}`;
      const boostsTarget = `${COUNTER_CHANNELS.boosts.prefix}${boosts}`;
      const mottoTarget = COUNTER_CHANNELS.motto.label;

      const membersCh = await ensureLockedVoice(guild, category.id, membersTarget, COUNTER_CHANNELS.members.id);
      const boostsCh = await ensureLockedVoice(guild, category.id, boostsTarget, COUNTER_CHANNELS.boosts.id);
      const mottoCh = await ensureLockedVoice(guild, category.id, mottoTarget, COUNTER_CHANNELS.motto.id);

      COUNTER_CHANNELS.members.id = membersCh.id;
      COUNTER_CHANNELS.boosts.id = boostsCh.id;
      COUNTER_CHANNELS.motto.id = mottoCh.id;

      if (membersCh.name !== membersTarget) await membersCh.setName(membersTarget, 'VOX stats sync');
      if (boostsCh.name !== boostsTarget) await boostsCh.setName(boostsTarget, 'VOX stats sync');
      if (mottoCh.name !== mottoTarget) await mottoCh.setName(mottoTarget, 'VOX stats sync');

      console.log(`[VOX-RAW] synced: ${membersTarget} | ${boostsTarget} | ${mottoTarget}`);
      logger.info(`[VOX] Synced counters: ${membersTarget} | ${boostsTarget} | ${mottoTarget}`);
    } catch (error) {
      console.error('[VOX-RAW] Counter sync failed:', error);
      logger.error(`[VOX] Counter sync failed: ${error?.code || ''} ${error?.message || error}`);
    } finally {
      running = false;
    }
  };

  sync();
  return setInterval(sync, COUNTER_CHANNELS.intervalMs);
}

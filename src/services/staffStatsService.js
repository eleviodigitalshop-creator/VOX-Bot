import { logger } from '../utils/logger.js';

const activeVcSessions = new Map(); // `${guildId}:${userId}` -> joinedAtMs

export function getCurrentMonthKey(date = new Date()) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export class StaffStatsService {
  constructor(pool) {
    this.pool = pool;
    this.resetTimer = null;
  }

  async incrementStat(guildId, userId, field, amount = 1) {
    const allowed = new Set(['messages', 'vc_seconds', 'timeouts', 'bans', 'partnerships']);
    if (!allowed.has(field)) throw new Error(`Invalid staff stat field: ${field}`);

    const monthKey = getCurrentMonthKey();
    await this.pool.query(
      `
      INSERT INTO staff_monthly_stats (guild_id, user_id, month_key, ${field})
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (guild_id, user_id, month_key)
      DO UPDATE SET
        ${field} = staff_monthly_stats.${field} + EXCLUDED.${field},
        updated_at = NOW()
      `,
      [guildId, userId, monthKey, amount]
    );
  }

  async handleVoiceStateUpdate(oldState, newState) {
    const guildId = newState.guild?.id || oldState.guild?.id;
    const userId = newState.id;
    if (!guildId || !userId) return;

    const member = newState.member || oldState.member;
    if (member?.user?.bot) return;

    const key = `${guildId}:${userId}`;
    const wasInVc = Boolean(oldState.channelId);
    const isInVc = Boolean(newState.channelId);

    if (!wasInVc && isInVc) {
      activeVcSessions.set(key, Date.now());
    } else if (wasInVc && !isInVc) {
      const joinedAt = activeVcSessions.get(key);
      activeVcSessions.delete(key);
      if (joinedAt) {
        const seconds = Math.max(0, Math.floor((Date.now() - joinedAt) / 1000));
        if (seconds > 0) {
          await this.incrementStat(guildId, userId, 'vc_seconds', seconds);
        }
      }
    }
  }

  async flushActiveVcSessions() {
    const now = Date.now();
    for (const [key, joinedAt] of activeVcSessions.entries()) {
      const [guildId, userId] = key.split(':');
      const seconds = Math.max(0, Math.floor((now - joinedAt) / 1000));
      activeVcSessions.set(key, now);
      if (seconds > 0) {
        await this.incrementStat(guildId, userId, 'vc_seconds', seconds).catch((err) =>
          logger.warn('[STAFF-STATS] Flush VC error:', err.message)
        );
      }
    }
  }

  async getUserStats(guildId, userId, monthKey = getCurrentMonthKey()) {
    const { rows } = await this.pool.query(
      `SELECT * FROM staff_monthly_stats WHERE guild_id = $1 AND user_id = $2 AND month_key = $3`,
      [guildId, userId, monthKey]
    );
    return (
      rows[0] || {
        guild_id: guildId,
        user_id: userId,
        month_key: monthKey,
        messages: 0,
        vc_seconds: 0,
        timeouts: 0,
        bans: 0,
        partnerships: 0,
      }
    );
  }

  async getLeaderboard(guildId, monthKey = getCurrentMonthKey(), limit = 15) {
    const { rows } = await this.pool.query(
      `
      SELECT *
      FROM staff_monthly_stats
      WHERE guild_id = $1 AND month_key = $2
      ORDER BY (messages + (vc_seconds / 60) + timeouts * 5 + bans * 10 + partnerships * 10) DESC
      LIMIT $3
      `,
      [guildId, monthKey, limit]
    );
    return rows;
  }

  async archiveAndResetMonth(guildId, monthKey = getCurrentMonthKey()) {
    await this.flushActiveVcSessions();

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT user_id, messages, vc_seconds, timeouts, bans, partnerships
         FROM staff_monthly_stats
         WHERE guild_id = $1 AND month_key = $2`,
        [guildId, monthKey]
      );

      if (rows.length > 0) {
        await client.query(
          `INSERT INTO staff_stats_archive (guild_id, month_key, snapshot) VALUES ($1, $2, $3::jsonb)`,
          [guildId, monthKey, JSON.stringify(rows)]
        );
      }

      await client.query(
        `DELETE FROM staff_monthly_stats WHERE guild_id = $1 AND month_key = $2`,
        [guildId, monthKey]
      );

      await client.query('COMMIT');
      logger.info(`[STAFF-STATS] Archived & reset ${rows.length} staff rows for ${guildId} (${monthKey})`);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  startMonthlyResetScheduler(guildId) {
    const check = async () => {
      const now = new Date();
      if (now.getUTCDate() !== 1) return;

      const prevDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
      const prevMonth = getCurrentMonthKey(prevDate);

      const { rows } = await this.pool.query(
        `SELECT 1 FROM staff_stats_archive WHERE guild_id = $1 AND month_key = $2 LIMIT 1`,
        [guildId, prevMonth]
      );

      const hasPrevRows = await this.pool.query(
        `SELECT 1 FROM staff_monthly_stats WHERE guild_id = $1 AND month_key = $2 LIMIT 1`,
        [guildId, prevMonth]
      );

      if (rows.length === 0 && hasPrevRows.length > 0) {
        await this.archiveAndResetMonth(guildId, prevMonth);
      }
    };

    check().catch((err) => logger.error('[STAFF-STATS] Monthly check failed:', err.message));
    this.resetTimer = setInterval(
      () => check().catch((err) => logger.error('[STAFF-STATS] Monthly check failed:', err.message)),
      60 * 60 * 1000
    );
  }
}

import pg from 'pg';

const { Pool } = pg;

let pool = null;
let schemaReadyPromise = null;

function getPool() {
    if (pool) return pool;

    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
        throw new Error('DATABASE_URL is not set');
    }

    const useSsl =
        process.env.PGSSLMODE === 'require' ||
        connectionString.includes('railway') ||
        process.env.NODE_ENV === 'production';

    pool = new Pool({
        connectionString,
        ssl: useSsl ? { rejectUnauthorized: false } : false,
    });

    return pool;
}

async function ensureSchema() {
    if (schemaReadyPromise) return schemaReadyPromise;

    schemaReadyPromise = (async () => {
        const db = getPool();
        await db.query(`
            CREATE TABLE IF NOT EXISTS case_counters (
                guild_id TEXT NOT NULL,
                action_type TEXT NOT NULL,
                last_number INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (guild_id, action_type)
            );
        `);

        await db.query(`
            CREATE TABLE IF NOT EXISTS active_case_locks (
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                action_type TEXT NOT NULL,
                case_number INTEGER NOT NULL,
                PRIMARY KEY (guild_id, user_id, action_type)
            );
        `);
    })().catch((err) => {
        schemaReadyPromise = null;
        throw err;
    });

    return schemaReadyPromise;
}

async function incrementCounter(client, guildId, actionType) {
    const { rows } = await client.query(
        `
        INSERT INTO case_counters (guild_id, action_type, last_number)
        VALUES ($1, $2, 1)
        ON CONFLICT (guild_id, action_type)
        DO UPDATE SET last_number = case_counters.last_number + 1
        RETURNING last_number
        `,
        [guildId, actionType],
    );

    return Number(rows[0].last_number);
}

/**
 * Contor secvențial per guild + prefix (ex: "Ban - #1", "Ban - #2").
 */
export async function getNextCaseLabel(guildId, prefix = 'Ban') {
    await ensureSchema();
    const db = getPool();
    const actionType = prefix.toLowerCase();
    const client = await db.connect();

    try {
        await client.query('BEGIN');
        const caseNumber = await incrementCounter(client, String(guildId), actionType);
        await client.query('COMMIT');
        return `${prefix} - #${caseNumber}`;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

/**
 * Caz unificat pentru /restrict:
 * - la "add": creează/refolosește cazul activ al userului (ex: "Restrict - #1")
 * - la "remove": refolosește cazul activ și îl șterge (închide)
 */
export async function getRestrictCaseLabel(guildId, userId, action, prefix = 'Restrict') {
    await ensureSchema();
    const db = getPool();
    const actionType = prefix.toLowerCase();
    const gId = String(guildId);
    const uId = String(userId);
    const client = await db.connect();

    try {
        await client.query('BEGIN');

        let caseNumber;

        if (action === 'add') {
            const existing = await client.query(
                `
                SELECT case_number
                FROM active_case_locks
                WHERE guild_id = $1 AND user_id = $2 AND action_type = $3
                `,
                [gId, uId, actionType],
            );

            if (existing.rows.length > 0) {
                caseNumber = Number(existing.rows[0].case_number);
            } else {
                caseNumber = await incrementCounter(client, gId, actionType);
                await client.query(
                    `
                    INSERT INTO active_case_locks (guild_id, user_id, action_type, case_number)
                    VALUES ($1, $2, $3, $4)
                    ON CONFLICT (guild_id, user_id, action_type)
                    DO UPDATE SET case_number = EXCLUDED.case_number
                    `,
                    [gId, uId, actionType, caseNumber],
                );
            }
        } else {
            const removed = await client.query(
                `
                DELETE FROM active_case_locks
                WHERE guild_id = $1 AND user_id = $2 AND action_type = $3
                RETURNING case_number
                `,
                [gId, uId, actionType],
            );

            if (removed.rows.length > 0) {
                caseNumber = Number(removed.rows[0].case_number);
            } else {
                caseNumber = await incrementCounter(client, gId, actionType);
            }
        }

        await client.query('COMMIT');
        return `${prefix} - #${caseNumber}`;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

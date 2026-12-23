import fs from 'node:fs/promises';
import path from 'node:path';

const FILE_PATH =
    process.env.CASE_COUNTER_FILE ||
    path.join(process.cwd(), 'data', 'case-counters.json');

let queue = Promise.resolve();

function readStore(raw) {
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
            return { counters: {}, activeCases: {} };
        }
        return {
            counters: parsed.counters && typeof parsed.counters === 'object' ? parsed.counters : {},
            activeCases: parsed.activeCases && typeof parsed.activeCases === 'object' ? parsed.activeCases : {},
        };
    } catch {
        return { counters: {}, activeCases: {} };
    }
}

export async function getRestrictCaseLabel(guildId, userId, action, prefix = 'Restrict') {
    const counterKey = `${guildId}:${prefix.toLowerCase()}`;
    const caseKey = `${guildId}:${userId}:${prefix.toLowerCase()}`;

    const run = async () => {
        let store = { counters: {}, activeCases: {} };
        try {
            const content = await fs.readFile(FILE_PATH, 'utf8');
            store = readStore(content);
        } catch {
            store = { counters: {}, activeCases: {} };
        }

        let caseNumber;

        if (action === 'add') {
            if (store.activeCases[caseKey]) {
                caseNumber = store.activeCases[caseKey];
            } else {
                caseNumber = (Number(store.counters[counterKey]) || 0) + 1;
                store.counters[counterKey] = caseNumber;
                store.activeCases[caseKey] = caseNumber;
            }
        } else {
            if (store.activeCases[caseKey]) {
                caseNumber = store.activeCases[caseKey];
                delete store.activeCases[caseKey];
            } else {
                // Fallback dacă userul avea deja rolul de dinainte să existe contorul
                caseNumber = (Number(store.counters[counterKey]) || 0) + 1;
                store.counters[counterKey] = caseNumber;
            }
        }

        await fs.mkdir(path.dirname(FILE_PATH), { recursive: true });
        await fs.writeFile(FILE_PATH, JSON.stringify(store, null, 2), 'utf8');

        return `${prefix} - #${caseNumber}`;
    };

    queue = queue.then(run, run);
    return queue;
}

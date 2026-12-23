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
            counters:
                parsed.counters && typeof parsed.counters === 'object'
                    ? parsed.counters
                    : {},
            activeCases:
                parsed.activeCases && typeof parsed.activeCases === 'object'
                    ? parsed.activeCases
                    : {},
        };
    } catch {
        return { counters: {}, activeCases: {} };
    }
}

async function loadStore() {
    try {
        const content = await fs.readFile(FILE_PATH, 'utf8');
        return readStore(content);
    } catch {
        return { counters: {}, activeCases: {} };
    }
}

async function saveStore(store) {
    await fs.mkdir(path.dirname(FILE_PATH), { recursive: true });
    await fs.writeFile(FILE_PATH, JSON.stringify(store, null, 2), 'utf8');
}

function enqueue(task) {
    queue = queue.then(task, task);
    return queue;
}

/**
 * Contor secvențial per guild + prefix (ex: "Ban - #1", "Ban - #2").
 */
export async function getNextCaseLabel(guildId, prefix = 'Ban') {
    const counterKey = `${guildId}:${prefix.toLowerCase()}`;

    return enqueue(async () => {
        const store = await loadStore();
        const nextNumber = (Number(store.counters[counterKey]) || 0) + 1;
        store.counters[counterKey] = nextNumber;

        await saveStore(store);
        return `${prefix} - #${nextNumber}`;
    });
}

/**
 * Caz unificat pentru /restrict:
 * - la "add": creează/refolosește cazul activ al userului (ex: "Restrict - #1")
 * - la "remove": refolosește cazul activ și îl închide
 */
export async function getRestrictCaseLabel(guildId, userId, action, prefix = 'Restrict') {
    const counterKey = `${guildId}:${prefix.toLowerCase()}`;
    const caseKey = `${guildId}:${userId}:${prefix.toLowerCase()}`;

    return enqueue(async () => {
        const store = await loadStore();
        let caseNumber;

        if (action === 'add') {
            if (store.activeCases[caseKey]) {
                caseNumber = store.activeCases[caseKey];
            } else {
                caseNumber = (Number(store.counters[counterKey]) || 0) + 1;
                store.counters[counterKey] = caseNumber;
                store.activeCases[caseKey] = caseNumber;
            }
        } else if (store.activeCases[caseKey]) {
            caseNumber = store.activeCases[caseKey];
            delete store.activeCases[caseKey];
        } else {
            caseNumber = (Number(store.counters[counterKey]) || 0) + 1;
            store.counters[counterKey] = caseNumber;
        }

        await saveStore(store);
        return `${prefix} - #${caseNumber}`;
    });
}

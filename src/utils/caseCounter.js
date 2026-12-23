import fs from 'node:fs/promises';
import path from 'node:path';

// Pe Railway, dacă ai volum montat (ex. /data), îl poți seta în Variables: CASE_COUNTER_FILE=/data/case-counters.json
// Altfel, folosește un fișier local în proiect (se resetează doar la redeploy dacă nu ai volum).
const FILE_PATH =
    process.env.CASE_COUNTER_FILE ||
    path.join(process.cwd(), 'data', 'case-counters.json');

let queue = Promise.resolve();

function readStore(raw) {
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

export async function getNextCaseLabel(guildId, prefix = 'Restrict') {
    const key = `${guildId}:${prefix.toLowerCase()}`;

    const run = async () => {
        let store = {};
        try {
            const content = await fs.readFile(FILE_PATH, 'utf8');
            store = readStore(content);
        } catch {
            store = {};
        }

        const nextNumber = (Number(store[key]) || 0) + 1;
        store[key] = nextNumber;

        await fs.mkdir(path.dirname(FILE_PATH), { recursive: true });
        await fs.writeFile(FILE_PATH, JSON.stringify(store, null, 2), 'utf8');

        return `${prefix} - #${nextNumber}`;
    };

    // Punem în coadă ca două comenzi date în aceeași secundă să nu se calce una pe alta
    queue = queue.then(run, run);
    return queue;
}

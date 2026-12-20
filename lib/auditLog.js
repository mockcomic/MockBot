const fs = require('node:fs');
const path = require('node:path');

/**
 * Append-only audit trail of everything the web portal changed, so a config
 * edit that surprised somebody can be traced to a time. Newest entries first
 * when read; capped so the file cannot grow without bound on a Pi's SD card.
 *
 * Lines: `ISO_TIMESTAMP <actor> <action> <detail>`
 */

const DATA_DIR = process.env.MOCKBOT_DATA_DIR
    ? path.resolve(process.env.MOCKBOT_DATA_DIR)
    : path.join(__dirname, '..', 'data');

const FILE = path.join(DATA_DIR, 'audit.log');
const MAX_LINES = 500;
const MAX_DETAIL = 300;

// Concurrent portal requests call record() at the same time, and capFile
// reads the whole file before trimming — an interleaved append+trim could
// rename away a line another record just appended. Every record queues
// behind this chain instead. writeLine() never rejects (it warns instead),
// so the chain stays usable for the process lifetime; record() still
// .catch()es to keep that true even if the contract ever changes.
let chain = Promise.resolve();
let tmpSeq = 0; // suffix for capFile's unique tmp names

/** One line of the trail. Never throws — an audit failure must not fail the change. */
async function record(actor, action, detail = '') {
    const stamp = new Date().toISOString();
    const safeDetail = String(detail)
        .replace(/[\r\n]+/g, ' ')
        .slice(0, MAX_DETAIL);
    const line = `${stamp} ${String(actor).replace(/\s+/g, '_')} ${String(action).replace(/\s+/g, '_')} ${safeDetail}`.trimEnd();
    // Serialized behind the module chain (see `chain` above): a trim must
    // only ever see the newest append, and two trims must not collide.
    chain = chain.then(() => writeLine(line)).catch(() => {});
    return chain;
}

async function writeLine(line) {
    try {
        fs.mkdirSync(path.dirname(FILE), { recursive: true });
        await fs.promises.appendFile(FILE, `${line}\n`, 'utf8');
        await capFile();
    } catch (err) {
        console.warn(`[audit] could not append: ${err.message}`);
    }
}

/**
 * Enforce the MAX_LINES bound the module advertises: keep only the newest
 * lines. (record() used to append forever — MAX_LINES was defined but never
 * applied, so the file grew without bound on a Pi's SD card.) Writes are
 * atomic (tmp + rename) so a crash mid-trim cannot lose the whole trail.
 */
async function capFile() {
    const content = await fs.promises.readFile(FILE, 'utf8');
    const lines = content.split('\n').filter(line => line.trim());
    if (lines.length <= MAX_LINES) return;
    // Unique per trim: the chain already keeps two trims from overlapping
    // in-process, and a unique name also keeps a stale or foreign `.tmp`
    // from being renamed over the trail (two writers on one fixed path
    // collide — the loser's rename ENOENTs with a misleading warn).
    const tmp = `${FILE}.tmp-${process.pid}-${(tmpSeq += 1)}`;
    await fs.promises.writeFile(tmp, `${lines.slice(-MAX_LINES).join('\n')}\n`, 'utf8');
    await fs.promises.rename(tmp, FILE);
}

/** Newest first, at most `limit` lines. */
async function read(limit = 100) {
    let content;
    try {
        content = await fs.promises.readFile(FILE, 'utf8');
    } catch (err) {
        if (err.code === 'ENOENT') return [];
        throw err;
    }
    return content
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .slice(-Math.max(1, limit))
        .reverse();
}

module.exports = { FILE, DATA_DIR, record, read };

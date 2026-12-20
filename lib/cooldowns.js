/**
 * In-memory per-user-per-command cooldowns.
 *
 * Enforced centrally in bot.js `runCommand` (owner exempt) and by the button
 * dispatcher for control spam. Nothing here needs to survive a restart —
 * the worst a restart can cost is one free extra command.
 */

/** @type {Map<string, {at: number, limitMs: number}>} key `userId:name` → last pass + window */
const last = new Map();

/**
 * Sliding check: pass when `seconds` have elapsed since the user's last pass
 * for this key, and record the pass. seconds <= 0 always passes.
 */
function check(userId, name, seconds) {
    const limit = Number(seconds) || 0;
    if (limit <= 0) return true;
    const key = `${userId}:${name}`;
    const now = Date.now();
    const limitMs = limit * 1000;
    const previous = last.get(key);
    if (previous !== undefined) {
        // A config change can widen the window between two calls of the same
        // key; the newest requested limit is the one in force.
        previous.limitMs = limitMs;
        if (now - previous.at < previous.limitMs) return false;
    }
    last.set(key, { at: now, limitMs });
    return true;
}

/**
 * Forget entries whose cooldown has fully elapsed so the map cannot grow
 * unbounded. (The old fixed 60s cutoff silently halved every cooldown longer
 * than a minute: the entry was swept while the window was still open.)
 */
const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of last) if (entry.at + entry.limitMs <= now) last.delete(key);
}, 30_000);
sweep.unref?.();

module.exports = { check, last, __reset: () => last.clear() };

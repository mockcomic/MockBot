const { SlashCommandBuilder } = require('discord.js');
const { requireQueue, isBlocked } = require('../lib/musicGuards');
const { disconnect } = require('../lib/music');
const queueResume = require('../lib/queueResume');

/**
 * Sleep timer: leave the voice channel after N minutes (or when the queue
 * runs dry with `off`… rather `queue`). In-memory on purpose — a restart
 * clearing the timer is acceptable semantics (and rare, thanks to
 * lib/queueResume). Setting it again replaces it; `off` cancels.
 *
 * Anyone who can control the queue (same guard as `volume`) may set it,
 * because it affects what everyone hears.
 */

/** @type {Map<string, {timer: NodeJS.Timeout, until: number}>} guildId -> live timer */
const timers = new Map();

const MINUTES = 480; // 8h sanity cap; this is a sleep timer, not a scheduler

function cancel(guildId) {
    const t = timers.get(String(guildId));
    if (!t) return false;
    if (t.timer) clearTimeout(t.timer);
    if (t.finishOnce && t.distube) t.distube.off('finish', t.finishOnce);
    if (t.goneOnce && t.distube) {
        // The queue-gone pair rides with the finish listener (see below).
        t.distube.off('deleteQueue', t.goneOnce);
        t.distube.off('disconnect', t.goneOnce);
    }
    timers.delete(String(guildId));
    return true;
}

function arm(distube, guildId, minutes) {
    cancel(guildId);
    const timer = setTimeout(() => {
        timers.delete(String(guildId));
        // Disconnect whatever is still running in this guild, queue or not.
        disconnect(distube, distube.getQueue(guildId), guildId).catch(() => {});
        // A sleep-timer exit is deliberate: like stop/leave, the queue must
        // not replay after a restart — and the musicBot 'disconnect'
        // fallback never runs (queue.stop() detaches the voice listeners
        // before voices.leave() emits it). The 'queue' path needs no forget
        // of its own: musicBot's finish handler already dropped the
        // snapshot when the queue ended.
        queueResume.forget(guildId);
    }, minutes * 60_000);
    timer.unref?.();
    timers.set(String(guildId), { timer, until: Date.now() + minutes * 60_000 });
}

function usage(prefix) {
    return `Usage: \`${prefix}sleep <minutes 1-${MINUTES} | queue | off>\``;
}

module.exports = {
    name: 'sleep',
    aliases: ['timer', 'sleeptimer'],
    description: 'Leave the voice channel after N minutes, or when the queue ends',
    usage: 'sleep <minutes | queue | off>',
    examples: [
        '!sleep 30 → leave in 30 minutes',
        '!sleep queue → leave when the queue ends',
        '!sleep off → cancel the timer',
    ],
    notes: 'Up to 480 minutes; a bot restart clears the timer.',
    category: 'music',
    data: new SlashCommandBuilder()
        .setName('sleep')
        .setDescription('Auto-leave after a while: minutes, queue end, or off')
        .addStringOption(option =>
            option.setName('duration')
                .setDescription(`Minutes (1-${MINUTES}), "queue" (leave when the queue ends), or "off"`)
                .setRequired(true),
        ),

    async execute(ctx) {
        const guildId = ctx.guild.id;
        const raw = String(ctx.option('duration') ?? ctx.args[0] ?? '').trim().toLowerCase();
        if (!raw) return ctx.reply(usage(ctx.prefix));

        if (raw === 'off' || raw === 'cancel') {
            return ctx.reply(
                cancel(guildId) ? '😴 Sleep timer cancelled.' : '😴 No sleep timer is running.',
            );
        }

        const queue = ctx.distube.getQueue(guildId);
        if (queue) {
            const guard = await requireQueue(ctx);
            if (isBlocked(guard)) return ctx.reply(guard.reply);
        }

        if (raw === 'queue' || raw === 'end') {
            // Check BEFORE cancelling: a running minutes timer must survive
            // a `sleep queue` on an empty (24/7 parked) queue — otherwise
            // this silently drops the timer and reports "nothing playing".
            if (!queue) return ctx.reply('Nothing is playing — `sleep <minutes>` sets a timer anyway.');
            cancel(guildId);
            // A cancellable finish listener (cancel() removes it). Kept in the
            // same map so both timer kinds live in one place. It must be a
            // `on`/self-removing listener, NOT `once`: with `once`, another
            // guild's finish consumes the listener on its wrong-guild early
            // return and this timer silently never fires.
            const finishOnce = q => {
                if (q.id !== guildId) return;
                cancel(guildId);
                disconnect(ctx.distube, q, guildId).catch(() => {});
            };
            ctx.distube.on('finish', finishOnce);
            // The queue can also vanish without a finish event — stop,
            // leave and disconnect all end in Queue#remove(), which emits
            // 'deleteQueue' (a destroyed connection also emits
            // 'disconnect'). Without this pair the finish listener and the
            // map entry leak per cycle (distube warns past 10 listeners).
            const goneOnce = () => {
                if (timers.get(guildId)?.finishOnce === finishOnce) cancel(guildId);
            };
            ctx.distube.on('deleteQueue', goneOnce);
            ctx.distube.on('disconnect', goneOnce);
            timers.set(String(guildId), { timer: null, finishOnce, goneOnce, distube: ctx.distube, until: Infinity });
            return ctx.reply('😴 I will leave when this queue ends.');
        }

        const minutes = Number.parseInt(raw, 10);
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > MINUTES) {
            return ctx.reply(`❌ ${usage(ctx.prefix)}`);
        }
        arm(ctx.distube, guildId, minutes);
        return ctx.reply(`😴 Sleeping in ${minutes} minute${minutes === 1 ? '' : 's'} — I will leave the voice channel then.`);
    },
};

module.exports.timers = timers;
module.exports.cancel = cancel;
module.exports.arm = arm;

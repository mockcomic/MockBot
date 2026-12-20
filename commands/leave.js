const { SlashCommandBuilder } = require('discord.js');
const { requireQueue, isBlocked } = require('../lib/musicGuards');
const { disconnect } = require('../lib/music');
const queueResume = require('../lib/queueResume');

/**
 * Manual exit — 24/7 mode otherwise keeps the connection on purpose, so
 * there has to be a way to say "go home". Clears the queue and disconnects.
 * Queue#stop() alone never hangs up (it only stops the player), so the
 * disconnect helper has to destroy the voice connection too.
 */
module.exports = {
    name: 'leave',
    aliases: ['disconnect', 'dc'],
    description: 'Disconnect from the voice channel (even in 24/7 mode)',
    usage: 'leave',
    examples: [
        '!leave → disconnect from the voice channel',
    ],
    notes: 'Works even in 24/7 mode, where a finished queue would otherwise stay parked. `leave`, `disconnect` and `dc` are the same command.',
    category: 'music',
    data: new SlashCommandBuilder()
        .setName('leave')
        .setDescription('Disconnect the bot from the voice channel'),

    async execute(ctx) {
        const queue = ctx.distube.getQueue(ctx.guild);
        if (queue) {
            // State-changing like stop/pause/skip: same voice channel + DJ
            // role. (The old { sameVoice: false } is requireQueue's fast
            // path for READ-ONLY callers — documented as such — and made
            // the guard dead: any member could kick the bot out mid-song.)
            const guard = await requireQueue(ctx);
            if (isBlocked(guard)) return ctx.reply(guard.reply);
        } else {
            // Parked (24/7 leftover after the last song): still hang up —
            // voices.leave falls back to destroying the bare voice
            // connection. Anyone sitting in the bot's channel may pull the
            // plug; a stranger elsewhere cannot. (channelId, the same field
            // requireQueue reads — set whenever a member is connected.)
            const botChannel = ctx.guild.members?.me?.voice?.channel ?? null;
            if (botChannel && ctx.member?.voice?.channelId !== botChannel.id) {
                return ctx.reply(`You must be in ${botChannel.name} to disconnect me.`);
            }
        }

        await disconnect(ctx.distube, queue, ctx.guild.id);
        // The disconnect-event fallback in musicBot.js never runs on this
        // path: queue.stop() detaches the voice listeners BEFORE
        // voices.leave() emits 'disconnect' (verified in distube), so
        // forget the resume snapshot explicitly, like stop does — a queue
        // the user left must not replay after a restart.
        queueResume.forget(ctx.guild.id);
        return ctx.reply('👋 Left the voice channel.');
    },
};

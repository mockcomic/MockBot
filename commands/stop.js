const { SlashCommandBuilder } = require('discord.js');
const { requireQueue, isBlocked } = require('../lib/musicGuards');
const { disconnect } = require('../lib/music');
const queueResume = require('../lib/queueResume');

module.exports = {
    name: 'stop',
    description: 'Stop the music, clear the queue and disconnect',
    usage: 'stop',
    examples: [
        '!stop → clear the queue and leave the voice channel',
    ],
    notes: 'Clears the queue AND hangs up: the idle watcher cannot re-arm once the queue is gone, so a bare Queue#stop() would leave the bot parked in the channel. Use `clear` to empty the queue but let the current song finish, or `leave` when no queue is left.',
    data: new SlashCommandBuilder().setName('stop').setDescription('Stop the music, clear the queue and disconnect'),

    async execute(ctx) {
        const guard = await requireQueue(ctx);
        if (isBlocked(guard)) return ctx.reply(guard.reply);

        // Queue#stop() alone only stops the player — the VoiceConnection
        // stays alive in the channel, and with the queue gone the idle
        // watcher can never re-arm, so the bot would linger forever in
        // non-24/7 servers. Route through the shared disconnect helper
        // (stop + leave), matching the README's "clears the queue and
        // disconnects".
        await disconnect(ctx.distube, guard.queue, ctx.guild.id);
        queueResume.forget(ctx.guild.id); // a manual stop must not come back on restart
        return ctx.reply('⏹️ Stopped the music and left the voice channel.');
    },
};

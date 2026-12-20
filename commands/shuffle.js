const { SlashCommandBuilder } = require('discord.js');
const { requireQueue, isBlocked, explainError } = require('../lib/musicGuards');
const queueResume = require('../lib/queueResume');

module.exports = {
    name: 'shuffle',
    aliases: ['mix'],
    description: 'Shuffle the pending queue (the playing song stays put)',
    usage: 'shuffle',
    examples: [
        '!shuffle → randomise everything after the playing song',
    ],
    notes: 'Needs at least 3 songs queued; the 🔀 button on the player embeds does the same.',
    data: new SlashCommandBuilder().setName('shuffle').setDescription('Shuffle the pending queue'),

    async execute(ctx) {
        const guard = await requireQueue(ctx);
        if (isBlocked(guard)) return ctx.reply(guard.reply);
        const { queue } = guard;

        if (queue.songs.length < 3) {
            // Exact count: "two more" is only right from 1 song — from 2 it is
            // one more that unlocks the shuffle.
            const need = 3 - queue.songs.length;
            return ctx.reply(`Add at least ${need} more song${need === 1 ? '' : 's'} before shuffling.`);
        }

        try {
            await queue.shuffle();
            // shuffle() reorders queue.songs — keep the restart snapshot in
            // step (see playnext).
            queueResume.snapshotQueue(queue);
        } catch (err) {
            return ctx.reply(`❌ ${explainError(err)}`);
        }
        return ctx.reply(`🔀 Shuffled the remaining ${queue.songs.length - 1} song(s).`);
    },
};

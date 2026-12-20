const { SlashCommandBuilder } = require('discord.js');
const { requireQueue, isBlocked, resolveJumpTarget, explainError } = require('../lib/musicGuards');
const queueResume = require('../lib/queueResume');

module.exports = {
    name: 'jump',
    description: 'Jump to a queue position (2 = next song, negative numbers go back through history)',
    usage: 'jump <position>',
    examples: [
        '!jump 5 → jump to queue row 5',
        '!jump -1 → previous song from history',
    ],
    notes: 'Positions match `queue`: 2 is the next song. 1 is the playing song — use `skip` for that.',
    data: new SlashCommandBuilder()
        .setName('jump')
        .setDescription('Jump to a queue position (2 = next song, negative = history)')
        .addIntegerOption(option =>
            option
                .setName('position')
                .setDescription('Position from `queue`: 2 = next song, -1 = previous song')
                .setMinValue(-50)
                .setMaxValue(1000)
                .setRequired(true),
        ),

    async execute(ctx) {
        const guard = await requireQueue(ctx);
        if (isBlocked(guard)) return ctx.reply(guard.reply);
        const { queue } = guard;

        const position = Number.parseInt(ctx.args[0], 10);
        if (Number.isNaN(position)) {
            return ctx.reply(`Usage: \`${ctx.prefix}jump <position>\` — use \`${ctx.prefix}queue\` to see positions.`);
        }

        const target = resolveJumpTarget(position, queue.songs.length, queue.previousSongs.length);
        if (!target.ok) return ctx.reply(`❌ ${target.error}`);

        try {
            await queue.jump(target.apiPosition);
            // jump() splices queue.songs directly — refresh the restart
            // snapshot so a crash before the next add cannot replay the
            // pre-jump order (same discipline as playnext/remove).
            queueResume.snapshotQueue(queue);
        } catch (err) {
            return ctx.reply(`❌ ${explainError(err)}`);
        }

        const where = target.apiPosition > 0 ? `song **${target.position}**` : `song **${target.position}** (history)`;
        return ctx.reply(`⏭️ Jumped to ${where}.`);
    },
};

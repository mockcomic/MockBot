const { SlashCommandBuilder } = require('discord.js');
const { requireQueue, isBlocked } = require('../lib/musicGuards');
const { queuePayload } = require('../lib/musicUi');

/**
 * The queue listing, 10 rows per page, with ◀ ▶ buttons (lib/musicUi.js
 * handles the paging clicks — same row numbering `jump` accepts).
 */
module.exports = {
    name: 'queue',
    aliases: ['q'],
    description: 'Show the current music queue (10 songs per page)',
    usage: 'queue [page]',
    examples: [
        '!queue → page 1 (10 rows per page)',
        '!queue 3 → page 3',
        '◀ ▶ buttons on the queue message page the same view',
    ],
    notes: 'Row 1 (▶) is the song playing now — that is the numbering `jump`, `remove` and `move` use.',
    category: 'music',
    data: new SlashCommandBuilder()
        .setName('queue')
        .setDescription('Show the current music queue')
        .addIntegerOption(option =>
            option.setName('page').setDescription('Page number (10 songs per page)').setMinValue(1),
        ),

    async execute(ctx) {
        const guard = await requireQueue(ctx, { sameVoice: false });
        if (isBlocked(guard)) return ctx.reply(guard.reply);

        const page = Number.parseInt(ctx.args[0], 10);
        return ctx.reply(queuePayload(guard.queue, Number.isNaN(page) ? 1 : page, ctx.guild.name));
    },
};

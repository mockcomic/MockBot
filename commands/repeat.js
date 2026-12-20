const { SlashCommandBuilder } = require('discord.js');
const { requireQueue, isBlocked } = require('../lib/musicGuards');
const { loopLabel } = require('../lib/musicFormat');

// DisTube RepeatMode: 0 = disabled, 1 = this song, 2 = all queue
const MODES = {
    off: 0, '0': 0, disable: 0, none: 0,
    song: 1, one: 1, '1': 1,
    queue: 2, all: 2, '2': 2,
};

module.exports = {
    name: 'repeat',
    aliases: ['loop'],
    description: 'Set repeat mode: off, song, or queue',
    usage: 'repeat <off | song | queue>',
    examples: [
        '!repeat song → loop the current song forever',
        '!repeat queue → repeat the whole queue',
        '!loop off → back to normal (`loop` is an alias)',
    ],
    notes: 'The 🔁 button on the player embeds cycles Off → This Song → All Queue.',
    data: new SlashCommandBuilder()
        .setName('repeat')
        .setDescription('Set repeat mode')
        .addStringOption(option =>
            option
                .setName('mode')
                .setDescription('Repeat mode')
                .setRequired(true)
                .addChoices(
                    { name: 'Off', value: 'off' },
                    { name: 'This Song', value: 'song' },
                    { name: 'All Queue', value: 'queue' },
                ),
        ),

    async execute(ctx) {
        const guard = await requireQueue(ctx);
        if (isBlocked(guard)) return ctx.reply(guard.reply);
        const { queue } = guard;

        const key = String(ctx.args[0] ?? '').toLowerCase();
        // Object.hasOwn, not a bare lookup: MODES is a plain literal, so
        // `repeat constructor`/`repeat toString` resolve through
        // Object.prototype and feed a Function to setRepeatMode (a generic
        // DisTube error) instead of the friendly usage reply below.
        const mode = Object.hasOwn(MODES, key) ? MODES[key] : undefined;
        if (mode === undefined) {
            return ctx.reply(
                `Current repeat mode: **${loopLabel(queue.repeatMode)}**. ` +
                `Usage: \`${ctx.prefix}repeat <off | song | queue>\``,
            );
        }

        // setRepeatMode() TOGGLES a re-set mode back to off (distube
        // Queue#setRepeatMode: repeatMode === mode -> 0), so confirm the
        // mode the queue actually ended up in, not the one requested.
        queue.setRepeatMode(mode);
        return ctx.reply(`🔁 Repeat mode set to **${loopLabel(queue.repeatMode)}**.`);
    },
};

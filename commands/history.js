const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const history = require('../lib/playHistory');
const { COLOR, mdTitle } = require('../lib/musicFormat');
const { clip } = require('../lib/respond');

/**
 * Read-only history view. Recent plays are filtered to the invoking server
 * (lib/playHistory.js records a guildId per entry) so one server's requester
 * tags never surface in another server's history; the most-played list is
 * bot-wide by design — public track titles and counts, nothing personal.
 * Counts survive restarts: data/history.json.
 */

/** `42s ago` / `7m ago` / `3h ago` / `2d ago` — history lines stay short. */
function ago(ts) {
    const seconds = Math.max(0, Math.floor((Date.now() - (ts ?? 0)) / 1000));
    if (seconds < 60) return 'just now';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
}

module.exports = {
    name: 'history',
    aliases: ['played', 'recent'],
    description: 'Recently played songs and the most-played tracks',
    usage: 'history',
    category: 'music',
    examples: [
        '!history → this server\'s last plays + the most-played tracks',
        '/history → the same view as slash',
    ],
    notes: 'Recent plays are per-server; top tracks are across all servers. The counters survive restarts (data/history.json).',
    data: new SlashCommandBuilder().setName('history').setDescription('Recently played songs and the most-played tracks'),

    async execute(ctx) {
        const guildId = String(ctx.guild?.id ?? '');
        const recent = history.recentPlays(100)
            .filter(entry => String(entry.guildId ?? '') === guildId)
            .slice(0, 8);
        const top = history.top(5, 'plays');

        if (!recent.length && !top.length) {
            return ctx.reply('Nothing in the history yet — `play` something first!');
        }

        const recentLines = recent.length
            ? recent.map(entry => {
                // mdTitle escapes ] ( ) ~ > | so a remote title cannot break
                // the markdown link — clip only shortens.
                const title = entry.url
                    ? `[${mdTitle(entry.name, 60)}](${entry.url})`
                    : clip(entry.name ?? 'Unknown title', 80);
                return `• ${title}${entry.by ? ` — ${entry.by}` : ''} · ${ago(entry.ts)}`;
            }).join('\n')
            : '_No plays recorded in this server yet._';

        const topLines = top.length
            ? top.map(entry => `• ${clip(entry.name, 60)} — \`${entry.plays}\` play${entry.plays === 1 ? '' : 's'}`).join('\n')
            : '_No tracks counted yet._';

        const embed = new EmbedBuilder()
            .setColor(COLOR.accent)
            .setTitle('🎧 History')
            .addFields(
                { name: clip(`Recently played — ${ctx.guild?.name ?? 'this server'}`, 256), value: clip(recentLines, 1024) },
                { name: 'Most played (all servers)', value: clip(topLines, 1024) },
            )
            .setFooter({ text: 'Recent plays are per-server · counts survive restarts' });

        return ctx.reply({ embeds: [embed] });
    },
};

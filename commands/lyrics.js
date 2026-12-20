const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { Client: Genius } = require('genius-lyrics');
const { COLOR, songLink } = require('../lib/musicFormat');
const { clip } = require('../lib/respond');

/**
 * Lyrics via Genius (no API key required; GENIUS_TOKEN reduces rate limits).
 * The lyrics text is remote, so it is clipped to the embed limit, and the
 * client's global allowedMentions keeps any @everyone inside it harmless.
 */

const genius = new Genius(process.env.GENIUS_TOKEN || undefined);

module.exports = {
    name: 'lyrics',
    description: 'Show lyrics for the playing song or a search',
    usage: 'lyrics [search terms]',
    examples: [
        '!lyrics → lyrics of the playing song',
        '!lyrics <artist> <song> → search Genius for anything',
    ],
    notes: 'Remote text, clipped to fit the embed; set GENIUS_TOKEN in .env for fewer rate limits.',
    category: 'music',
    data: new SlashCommandBuilder()
        .setName('lyrics')
        .setDescription('Show lyrics for the playing song or a search')
        .addStringOption(option =>
            option.setName('search').setDescription('Defaults to the playing song'),
        ),

    async execute(ctx) {
        const query = String(ctx.option('search') ?? ctx.args.join(' ')).trim();

        // The Genius request can run past the 3s interaction budget.
        await ctx.defer();

        let search = query;
        if (!search) {
            const queue = ctx.distube.getQueue(ctx.guild?.id);
            const song = queue?.songs?.[0];
            if (!song) return ctx.reply('Nothing is playing — pass a search: `lyrics <artist> <song>`.');
            search = String(song.name);
        }

        let text = null;
        let hit = null;
        try {
            // genius-lyrics v4 hangs the search off the songs client — the
            // Client itself has no .search() (every lyrics call died with a
            // TypeError before this). No limit option exists: per_page=5 is
            // hardcoded, and the top hit is what we want.
            const results = await genius.songs.search(search);
            hit = results?.[0] ?? null;
            if (hit) text = await hit.lyrics();
        } catch (err) {
            console.warn('[lyrics]', err.message);
            return ctx.reply(`❌ Could not fetch lyrics: ${clip(err.message ?? String(err), 300)}`);
        }

        if (!hit || !text?.trim()) {
            return ctx.reply(`🔎 No lyrics found for ${query ? `\`${clip(query, 100)}\`` : 'the playing song'}.`);
        }

        const body = clip(text.replace(/\r\n/g, '\n').trim(), 4000);
        const embed = new EmbedBuilder()
            .setColor(COLOR.info)
            .setTitle(`📜 ${clip(hit.title ?? 'Lyrics', 200)}`)
            .setDescription(body || '*(lyrics not available)*')
            .setFooter({
                text: `Artist: ${clip(hit.artist?.name ?? 'Unknown', 100)} · from genius.com`,
            });
        if (hit.thumbnail) embed.setThumbnail(hit.thumbnail);

        return ctx.reply({ embeds: [embed] });
    },
};

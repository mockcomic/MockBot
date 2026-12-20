const { SlashCommandBuilder } = require('discord.js');
const { YtDlpPluginPatched } = require('../lib/YtDlpPluginPatched');
const { insertNext, isUrl, parseInvocation } = require('../lib/music');
const { songLink, mdTitle } = require('../lib/musicFormat');
const { playChannelReply, requireQueue, isBlocked } = require('../lib/musicGuards');
const { clip } = require('../lib/respond');
const queueResume = require('../lib/queueResume');

/**
 * `playnext` — resolve a URL (or plain terms via ytsearch1) and drop the
 * result in at queue position 2, right after the song playing now. With no
 * live queue it behaves like `play`: joins your voice channel and starts
 * playback. A playlist URL inserts every song of the list at once.
 *
 * Insertion is the same direct splice `remove`/`move` use (DisTube v5 has no
 * insert API); the restart snapshot is refreshed right after, like addSong.
 */
module.exports = {
    name: 'playnext',
    description: 'Insert a song or playlist at queue position 2, right after the current song',
    usage: 'playnext <url | search terms>   (--playlist = insert the whole playlist)',
    category: 'music',
    examples: [
        '!playnext https://youtu.be/… → the video plays right after the current song',
        '!playnext lofi beats → the top search hit lands at position 2',
        '!playnext <url>&list=… --playlist → every song of that list queues next',
        '/playnext query:<url> playlist:true → the same as --playlist',
    ],
    notes: 'Needs the bot to be playing — with no queue it joins you and starts one. Same voice-channel + DJ rules as the other queue controls; `play!`-style auto-pick does not apply here (no picker).',
    data: new SlashCommandBuilder()
        .setName('playnext')
        .setDescription('Insert a song or playlist right after the current song')
        .addStringOption(option =>
            option.setName('query').setDescription('Song URL, playlist URL or search terms').setRequired(true),
        )
        .addBooleanOption(option =>
            option.setName('playlist').setDescription('Insert the whole playlist the URL belongs to'),
        ),

    async execute(ctx) {
        if (!ctx.guild) return ctx.reply('Music commands only work in a server.');

        const wrongChannel = playChannelReply(ctx.guild, ctx.channel);
        if (wrongChannel) return ctx.reply(wrongChannel);

        const voiceChannel = ctx.member?.voice?.channel
            ?? (await ctx.guild.members.fetch(ctx.user.id).catch(() => null))?.voice?.channel;
        if (!voiceChannel) return ctx.reply('Join a voice channel first, then try again.');

        // A queue that exists but is empty (24/7 parked after the last song)
        // is not "playing": inserting into it would be meaningless, so those
        // take the start-playback path instead.
        const live = ctx.distube.getQueue(ctx.guild);
        const queue = live && live.songs?.length ? live : null;
        if (queue) {
            const guard = await requireQueue(ctx);
            if (isBlocked(guard)) return ctx.reply(guard.reply);
        }

        const { query, playlist } = parseInvocation({
            args: ctx.args,
            option: name => ctx.option(name),
        });
        if (!query) return ctx.reply(`Usage: \`${ctx.config.prefix}playnext <url | search terms>\``);

        // Resolving through yt-dlp takes seconds — over the 3s interaction
        // budget — so defer first, then edit the reply (same as `play`).
        if (ctx.isSlash) await ctx.defer();

        const plugin = ctx.distube.plugins.find(p => p instanceof YtDlpPluginPatched);
        if (!plugin) return ctx.reply('❌ The yt-dlp plugin is not loaded, so nothing can be queued.');

        try {
            const input = isUrl(query) ? query : `ytsearch1:${query}`;
            let resolved = await plugin.resolve(input, { member: ctx.member }, { allowPlaylist: playlist === true });

            // Same unwrap rule as `play`: a ytsearch1 hit is a 1-song wrapper.
            if (resolved?.songs && !isUrl(query) && playlist !== true && resolved.songs.length === 1) {
                resolved = resolved.songs[0];
            }

            if (queue) {
                const songs = Array.isArray(resolved?.songs) ? resolved.songs : [resolved];
                const count = insertNext(queue, songs);
                queueResume.snapshotQueue(queue);
                const what = songs.length > 1
                    ? `**${count} songs** from playlist **${mdTitle(resolved?.name)}**`
                    : songLink(songs[0]);
                return ctx.reply(`⏩ Queued next at position 2: ${what}`);
            }

            await ctx.distube.play(voiceChannel, resolved, {
                member: ctx.member,
                textChannel: ctx.channel,
                message: ctx.message ?? undefined,
            });
            const what = Array.isArray(resolved?.songs)
                ? `playlist **${mdTitle(resolved.name)}** (${resolved.songs.length} songs)`
                : songLink(resolved);
            return ctx.reply(`✅ Nothing was playing, so ${what} is now playing in **${voiceChannel.name}**.`);
        } catch (err) {
            console.error('[playnext]', err);
            return ctx.reply(`❌ Could not queue that: ${clip(err?.message ?? String(err), 800)}`);
        }
    },
};
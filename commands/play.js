const { SlashCommandBuilder } = require('discord.js');
const crypto = require('node:crypto');
const { play, search, searchPlaylists, resolvePlaylistDescriptor, isUrl, parseInvocation } = require('../lib/music');
const { songLink, mdTitle } = require('../lib/musicFormat');
const { playChannelReply } = require('../lib/musicGuards');
const { clip } = require('../lib/respond');
const picker = require('../lib/searchPicker');

/**
 * `play` — URL goes straight in; plain search terms show a top-5 picker
 * (lib/searchPicker) instead of auto-picking the #1 hit and guessing wrong.
 * `--direct` (slash) / `play! <terms>` (prefix) keeps the old auto-pick.
 */
module.exports = {
    name: 'play',
    aliases: ['p'],
    description: 'Play a song or playlist from a URL or search terms',
    usage: 'play <url | search terms>   (--playlist = queue the whole playlist)   (play! terms = no picker)',
    examples: [
        '!play never gonna rick astley → top-5 picker, choose the right hit',
        '!play! lofi hip hop → auto-pick the #1 result',
        '!play https://youtu.be/… → play that video straight away',
        '!play <video-url>&list=… --playlist → queue the whole YouTube list',
        '/play query:<playlist url> playlist:true → the same as --playlist',
    ],
    notes: 'URLs skip the picker. Plain search shows the top 5 songs plus up to 3 📄 playlist matches (the picker expires after 3 minutes).',
    data: new SlashCommandBuilder()
        .setName('play')
        .setDescription('Play a song or playlist from a URL or search terms')
        .addStringOption(option =>
            option.setName('query').setDescription('Song URL, playlist URL or search terms').setRequired(true),
        )
        .addBooleanOption(option =>
            option.setName('direct')
                .setDescription('Skip the picker and play the top search result'),
        )
        .addBooleanOption(option =>
            option.setName('playlist')
                .setDescription('If the URL is one video inside a playlist, queue the whole playlist'),
        ),

    async execute(ctx) {
        if (!ctx.guild) return ctx.reply('Music commands only work in a server.');

        const wrongChannel = playChannelReply(ctx.guild, ctx.channel);
        if (wrongChannel) return ctx.reply(wrongChannel);

        const voiceChannel = ctx.member?.voice?.channel
            ?? (await ctx.guild.members.fetch(ctx.user.id).catch(() => null))?.voice?.channel;
        if (!voiceChannel) return ctx.reply('Join a voice channel first, then try again.');

        // `!play! data` — the bang is the opt-out from the picker; `--playlist`
        // (prefix) or the `playlist` slash option queues the whole list.
        const { query, direct, playlist } = parseInvocation({
            args: ctx.args,
            option: name => ctx.option(name),
        });
        if (!query) return ctx.reply(`Usage: \`${ctx.prefix}play <url | search terms>\``);

        // Resolving through yt-dlp takes seconds, which is over the 3s interaction
        // budget — defer first, then edit the "thinking" response.
        if (ctx.isSlash) await ctx.defer();

        const alreadyIn = ctx.distube.getQueue(ctx.guild)?.voiceChannel?.id;

        try {
            // URL or an explicit opt-out: one-shot resolve like before v3.4.
            if (isUrl(query) || direct) {
                const resolved = await play(ctx.distube, voiceChannel, query, {
                    member: ctx.member,
                    textChannel: ctx.channel,
                    message: ctx.message ?? undefined,
                    playlist,
                });

                const isPlaylist = Array.isArray(resolved?.songs);
                const what = isPlaylist
                    ? `playlist **${mdTitle(resolved.name)}** (${resolved.songs.length} songs)`
                    : songLink(resolved);

                const moved = alreadyIn && alreadyIn !== voiceChannel.id
                    ? ` Moved from <#${alreadyIn}> to follow you.`
                    : '';

                // The playSong/addSong embeds carry the detail; this only confirms
                // the slash command so it does not look like nothing happened.
                return ctx.reply(`✅ Queued ${what} in **${voiceChannel.name}**.${moved}`);
            }

            const results = await search(ctx.distube, query, 5);
            const playlists = await searchPlaylists(ctx.distube, query, 3);
            // Playlist descriptors go last; songs keep the first 5 slots.
            const items = [...results, ...playlists];
            if (!items.length) return ctx.reply(`❌ Nothing found for **${mdTitle(query, 100)}**.`);
            if (items.length === 1) {
                // Nothing to choose between — same behaviour as --direct.
                // A playlist descriptor must be resolved to a real Playlist first.
                const one = items[0];
                const toQueue = one.type === 'playlist'
                    ? await resolvePlaylistDescriptor(ctx.distube, one, { member: ctx.member })
                    : one;
                const resolved = await ctx.distube.play(voiceChannel, toQueue, {
                    member: ctx.member,
                    textChannel: ctx.channel,
                    message: ctx.message ?? undefined,
                }).then(() => toQueue);
                const what = Array.isArray(resolved?.songs)
                    ? `playlist **${mdTitle(resolved.name)}** (${resolved.songs.length} songs)`
                    : songLink(resolved);
                // Same "moved to follow you" note as the direct path: distube.play
                // joins (and moves) the bot, and alreadyIn was captured before it.
                const movedSingle = alreadyIn && alreadyIn !== voiceChannel.id
                    ? ` Moved from <#${alreadyIn}> to follow you.`
                    : '';
                return ctx.reply(`✅ Queued ${what} in **${voiceChannel.name}**.${movedSingle}`);
            }

            const token = crypto.randomBytes(8).toString('hex');
            picker.open(token, {
                items,
                voiceChannelId: voiceChannel.id,
                textChannelId: ctx.channel.id,
                guildId: ctx.guild.id,
                userId: ctx.user.id,
            });
            // `ephemeral` rides the OPTIONS argument (prepare() only honours it
            // there) — spreading it into the payload object would post the
            // picker publicly on the prefix path.
            return ctx.reply(picker.pickerPayload(query, items, token), { ephemeral: true });
        } catch (err) {
            console.error('[play]', err);
            // yt-dlp stderr is remote text of arbitrary length: clip it or the
            // reply can exceed Discord's 2000-char cap and be swallowed whole.
            return ctx.reply(`❌ Could not play that: ${clip(err?.message ?? String(err), 800)}`);
        }
    },
};

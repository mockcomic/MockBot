const {
    ActionRowBuilder,
    EmbedBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    MessageFlags,
} = require('discord.js');
const { register } = require('./components');
const { COLOR, songLink, mdTitle } = require('./musicFormat');
const { explainError, djReply } = require('./musicGuards');
const { resolvePlaylistDescriptor } = require('./music');

/**
 * The `play` search-result picker.
 *
 * Plain-text search used to auto-pick YouTube's #1 hit through
 * `ytsearch1:` — which silently queued whatever yt-dlp thought you meant.
 * Instead, resolve the top 5 (`ytsearch5:`) plus up to 3 playlist matches,
 * show them in a select menu, and queue the one the requester picks. URLs
 * skip the picker entirely.
 *
 * Entries hold `items`: Song instances and/or playlist descriptors
 * (`{type:'playlist', name, url, thumbnail}`); a picked descriptor is fully
 * resolved through the yt-dlp plugin at pick time.
 *
 * Results are held in memory only, keyed by a random token embedded in the
 * select's customId (`mb:pick:<token>`). Nothing is persisted: an expired or
 * stale picker just needs a fresh `play`. The picker belongs to whoever ran
 * the command. Pickers are delivered ephemeral (commands/play.js), so only
 * the person who ran `play` sees the select menu; the owner exemption in
 * chosen() can therefore only ever fire on the owner's own picker. Every
 * picker expires after PICKER_TTL_MS.
 */

const PICKER_TTL_MS = 3 * 60_000;
const MAX_PICKERS = 200;

/** @type {Map<string, {songs: object[], voiceChannelId: string, textChannelId: string, guildId: string, userId: string, expires: number}>} */
const pickers = new Map();

function prune() {
    const now = Date.now();
    for (const [token, p] of pickers) if (p.expires <= now) pickers.delete(token);
    while (pickers.size > MAX_PICKERS) pickers.delete(pickers.keys().next().value);
}

/**
 * Remember a pending search and return its interaction token.
 * @param {object} entry { items, voiceChannelId, textChannelId, guildId, userId }
 */
function open(token, entry) {
    prune();
    pickers.set(token, { ...entry, expires: Date.now() + PICKER_TTL_MS });
    return token;
}

/** The item list behind a picker, or null when expired/unknown. */
function peek(token) {
    const entry = pickers.get(String(token));
    if (!entry) return null;
    if (entry.expires <= Date.now()) {
        pickers.delete(String(token));
        return null;
    }
    return entry;
}

function fmtDuration(song) {
    if (!song) return '';
    if (song.isLive) return 'LIVE';
    const d = Math.max(0, Math.floor(song.duration ?? 0));
    const h = Math.floor(d / 3600);
    const m = Math.floor((d % 3600) / 60);
    const s = d % 60;
    return h
        ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
        : `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * Discord caps select-option labels at 100 chars. mdTitle escapes AFTER
 * slicing, so a 90-char title of bracket-heavy text could escape to ~180 and
 * Discord would reject the whole picker reply (400). Escape first, then cut;
 * a cut landing inside a `\x` escape leaves an unpaired trailing backslash,
 * so drop it.
 */
function optionLabel(text) {
    const escaped = mdTitle(text);
    if (escaped.length <= 100) return escaped;
    let cut = escaped.slice(0, 100);
    let trailing = 0;
    while (cut[cut.length - 1 - trailing] === '\\') trailing += 1;
    if (trailing % 2 === 1) cut = cut.slice(0, -1);
    return cut;
}

/**
 * The picker message: numbered results embed + one select menu.
 *
 * @param {string} query    what was searched (for the header)
 * @param {object[]} items  candidate Songs from plugin.search() plus playlist
 *                          descriptors ({type:'playlist'}) from searchPlaylists()
 * @param {string} token    the picker token from open()
 */
function pickerPayload(query, items, token) {
    const lines = items.map((s, i) => s.type === 'playlist'
        ? `**${i + 1}.** 📄 ${mdTitle(s.name, 90)} — \`playlist\`\n      all songs on pick`
        : `**${i + 1}.** ${songLink(s)} — \`${fmtDuration(s)}\`\n      ${mdTitle(s.uploader?.name ?? 'Unknown channel', 80)}`);

    const embed = new EmbedBuilder()
        .setColor(COLOR.info)
        .setTitle('🔎 Which one did you mean?')
        .setDescription(
            `Search: **${mdTitle(query, 100)}**\n\n${lines.join('\n')}\n\n` +
            'Pick below — the choice expires in 3 minutes.',
        );

    const menu = new StringSelectMenuBuilder()
        .setCustomId(`mb:pick:${token}`)
        .setPlaceholder('Choose a song or playlist to play')
        .addOptions(
            items.map((s, i) => new StringSelectMenuOptionBuilder()
                .setValue(String(i + 1))
                .setLabel(optionLabel(s.name))
                .setDescription(
                    s.type === 'playlist'
                        ? 'YouTube playlist • queue all songs'
                        : `${fmtDuration(s)} • ${mdTitle(s.uploader?.name ?? 'Unknown', 60)}`.slice(0, 95),
                ))
        );

    return { embeds: [embed], components: [new ActionRowBuilder().addComponents(menu)] };
}

/** Queue the chosen song and rewrite the message into a plain confirmation.
 *  Registered with components.dispatch, which calls handlers as
 *  (interaction, args, deps) — the middle argument must be taken even though
 *  the token comes from customId, or `deps` silently binds to `args` and
 *  deps.distube is undefined at the .play call. */
async function chosen(interaction, args, deps) {
    const [, , token] = String(interaction.customId).split(':');
    const entry = peek(token);

    if (!entry) {
        return interaction.update({ embeds: [], components: [], content: '⌛ That search expired — run `play` again.' });
    }
    if (interaction.user.id !== entry.userId && interaction.user.id !== String(process.env.OWNER ?? '')) {
        return interaction.reply({ content: 'Only the person who searched can pick the song.', flags: MessageFlags.Ephemeral });
    }

    const index = Number.parseInt(interaction.values?.[0] ?? '', 10) - 1;
    const item = entry.items[index];
    if (!item) return interaction.reply({ content: '❌ That choice is not one of the options.', flags: MessageFlags.Ephemeral });

    const guild = interaction.guild;

    // Picking a song can start or extend a queue — the DJ gate applies here
    // too, checked against whatever queue exists right now.
    const current = deps.distube?.getQueue?.(guild.id);
    const blocked = djReply(guild, interaction.member, current);
    if (blocked) return interaction.reply({ content: blocked, flags: MessageFlags.Ephemeral });
    const voiceChannel =
        interaction.member?.voice?.channel
        ?? guild.members.me?.voice?.channel
        ?? (guild.channels.cache.get(entry.voiceChannelId) ?? null);
    if (!voiceChannel) {
        return interaction.update({ embeds: [], components: [], content: '❌ Nobody was in a voice channel any more — `play` again.' });
    }

    pickers.delete(String(token));
    const textChannel = guild.channels.cache.get(entry.textChannelId) ?? interaction.channel;

    // distube.play joins voice and fetches a stream URL through yt-dlp, which
    // routinely blows the 3-second interaction budget — a late update()/reply()
    // then fails "Unknown interaction" (Discord shows "didn't respond", the bot
    // sits in the channel having played nothing). Defer the update immediately
    // so the message can be edited once playback actually starts.
    await interaction.deferUpdate().catch(() => {});

    // A playlist choice only holds a descriptor; the real track list is
    // resolved now, so the picker stays a single fast search call.
    let toQueue = item;
    if (item.type === 'playlist') {
        try {
            toQueue = await resolvePlaylistDescriptor(deps.distube, item, { member: interaction.member });
        } catch (err) {
            return interaction.message.edit({
                embeds: [], components: [],
                content: `❌ Could not load that playlist: ${explainError(err)}`,
            }).catch(() => {});
        }
    }

    // Capture where the bot sat BEFORE play(): distube.play joins (and thus
    // moves) the bot into voiceChannel, so reading me.voice.channelId after
    // the call always equals voiceChannel.id and the "moved to follow you"
    // note could never fire.
    const prevChannelId = guild.members.me?.voice?.channelId ?? null;

    try {
        await deps.distube.play(voiceChannel, toQueue, {
            member: interaction.member ?? await guild.members.fetch(interaction.user.id),
            textChannel,
            message: interaction.message,
        });
    } catch (err) {
        return interaction.message.edit({
            embeds: [], components: [],
            content: `❌ Could not play that: ${explainError(err)}`,
        }).catch(() => {});
    }

    const alreadyIn = prevChannelId && prevChannelId !== voiceChannel.id
        ? ` Moved to **${voiceChannel.name}** to follow you.`
        : '';
    const what = Array.isArray(toQueue?.songs)
        ? `playlist **${mdTitle(toQueue.name)}** (${toQueue.songs.length} songs)`
        : songLink(toQueue);
    return interaction.message.edit({
        embeds: [],
        components: [],
        content: `✅ Queued ${what} in **${voiceChannel.name}**.${alreadyIn}`,
    }).catch(() => {});
}

register('pick', chosen);

module.exports = {
    open,
    peek,
    pickers,
    pickerPayload,
    fmtDuration,
    chosen,
    PICKER_TTL_MS,
};
